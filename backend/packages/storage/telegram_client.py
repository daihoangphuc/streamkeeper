"""Telegram Bot API HTTP client wrapper."""
from __future__ import annotations

import asyncio
import os
import random
import zlib
from typing import AsyncIterator

import httpx

from packages.core.logging import get_logger
from packages.core.settings import Settings

log = get_logger(__name__)

# Shared retry schedule for bot API calls (read-only in every caller).
_RETRY_BACKOFF = (1, 2, 5, 10, 30)


def _retry_backoff_delay(attempt: int, backoff: tuple[int, ...] = _RETRY_BACKOFF) -> float:
    """Jitter fixed backoff so parallel failures do not retry in lockstep.

    A server-supplied ``retry_after`` (429) is deliberately NOT jittered: it is
    an explicit instruction from Telegram and must be honoured verbatim.
    """
    base = backoff[min(max(attempt, 1) - 1, len(backoff) - 1)]
    return base * random.uniform(0.8, 1.2)


class TelegramFileTooBigError(Exception):
    """Raised when Telegram Bot API getFile returns a 'file is too big' error."""
    pass


class TelegramFloodWaitError(Exception):
    """Raised when sendDocument exhausts retries while Telegram keeps answering 429.

    `retry_after` is the remaining seconds Telegram asked us to wait. Callers
    (finalize) treat this as a PAUSE, not a failure attempt: flood waits can
    last hours and the bot account recovers on its own.
    """

    def __init__(self, message: str, retry_after: float) -> None:
        super().__init__(message)
        self.retry_after = retry_after


# Helper to check if deleteMessages method is unsupported by Bot API server.
# Do NOT use raw substring "not found" because Telegram returns "message to delete not found"
# when a message is missing, which is a message-level error, not a method-level error.
def _is_method_unsupported(desc: str, status_code: int | None = None) -> bool:
    desc_lower = desc.lower()
    if "method not found" in desc_lower or "method is not available" in desc_lower:
        return True
    if status_code == 404 and "message" not in desc_lower:
        return True
    return False


class TelegramClient:
    def __init__(self, settings: Settings):
        self._token = settings.telegram_bot_token
        self._tokens: list[str] = getattr(settings, "bot_tokens_pool", None) or (
            [settings.telegram_bot_token] if getattr(settings, "telegram_bot_token", None) else []
        )
        self._token_index = 0
        self._chat_id = settings.telegram_chat_id
        self._archive_chats: list[str] = list(
            getattr(settings, "archive_chat_ids_pool", None)
            or ([settings.telegram_chat_id] if getattr(settings, "telegram_chat_id", None) else [])
        )
        self._api_base = settings.telegram_api_base.rstrip("/")
        # Local Bot API stores files under this dir and `getFile` returns an
        # ABSOLUTE path. When the file is not visible on our shared volume we
        # must strip this prefix before requesting /file/bot<token>/<path>,
        # otherwise the server looks for <data_dir>/var/lib/... and answers 404.
        self._bot_api_data_dir = (
            getattr(settings, "telegram_bot_api_data_dir", "") or ""
        ).rstrip("/")
        self._min_upload_interval = settings.telegram_min_upload_interval
        self._min_api_interval = settings.telegram_min_api_interval
        self._max_retries = settings.telegram_max_retries
        self._request_timeout = settings.telegram_request_timeout

        # Optimized connection limits for parallel prefetch & export
        limits = httpx.Limits(max_connections=16, max_keepalive_connections=8)
        self._client = httpx.AsyncClient(timeout=self._request_timeout, limits=limits)

        # Rate limiters
        self._rate_limiter = asyncio.Lock()
        self._last_upload_time = 0.0
        self._last_api_time = 0.0

        # Parallel uploads + adaptive pacing.
        # Before: one sendDocument at a time, hard-spaced by 1.2s. A recording
        # with 60 segments therefore needed >72s of pure waiting even on a fast
        # link, which is what made "Stop recording" look stuck for minutes.
        # Now: N uploads in flight, spaced by an interval that GROWS as soon as
        # Telegram answers 429 and decays back to the configured minimum after a
        # streak of clean uploads. Throughput without the 429 storm.
        self._upload_concurrency = max(1, int(getattr(settings, "telegram_upload_concurrency", 1)))
        self._upload_slots = asyncio.Semaphore(self._upload_concurrency)
        self._adaptive = bool(getattr(settings, "telegram_adaptive_rate_limit", True))
        self._upload_interval = self._min_upload_interval
        self._ok_streak = 0

        # deleteMessages method support state.
        # NOTE: these MUST stay in __init__. A previous edit accidentally left
        # them indented inside _note_upload_ok(), so every fresh client raised
        # AttributeError: '_delete_messages_supported' on the first delete.
        self._delete_messages_supported = True
        self._delete_messages_warned = False

    def _next_token(self) -> str:
        if not self._tokens:
            return self._token
        token = self._tokens[self._token_index % len(self._tokens)]
        self._token_index += 1
        return token

    def choose_chat_id(
        self, storage_key: str | None = None, explicit_chat_id: str | None = None
    ) -> str:
        """Select archive chat ID; shards consistently by recording prefix when multiple chats are configured."""
        if explicit_chat_id and str(explicit_chat_id).strip():
            return str(explicit_chat_id).strip()
        if len(self._archive_chats) > 1 and storage_key:
            prefix = storage_key.rsplit("/", 1)[0] if "/" in storage_key else storage_key
            idx = zlib.crc32(prefix.encode("utf-8")) % len(self._archive_chats)
            return self._archive_chats[idx]
        return self._chat_id

    # --- adaptive pacing helpers ------------------------------------------
    _MAX_UPLOAD_INTERVAL = 5.0

    def _note_rate_limited(self, retry_after: float) -> None:
        if not self._adaptive:
            return
        self._ok_streak = 0
        target = max(self._upload_interval * 1.6, min(retry_after, self._MAX_UPLOAD_INTERVAL))
        self._upload_interval = min(self._MAX_UPLOAD_INTERVAL, target)
        log.warning("telegram.pace_slowed", interval=round(self._upload_interval, 2))

    def _note_upload_ok(self) -> None:
        if not self._adaptive:
            return
        self._ok_streak += 1
        if self._ok_streak >= 10 and self._upload_interval > self._min_upload_interval:
            self._ok_streak = 0
            self._upload_interval = max(self._min_upload_interval, self._upload_interval * 0.7)
            log.info("telegram.pace_relaxed", interval=round(self._upload_interval, 2))

    def _mask(self, val: str) -> str:
        if not val:
            return ""
        return val[:6] + "***" if len(val) >= 6 else "***"

    def _redact_url(self, url: str) -> str:
        import re
        return re.sub(r"/bot[^/]+/", "/bot***/", url)

    async def close(self):
        await self._client.aclose()

    async def _wait_for_rate_limit(self, is_heavy: bool):
        # Reserve the next pacing slot under the lock, then sleep OUTSIDE it.
        # Holding the lock across the sleep meant that while an upload was
        # pacing (up to TELEGRAM_MIN_UPLOAD_INTERVAL=1.2s inside the lock),
        # every getFile for video serving queued behind it -- measured by the
        # user as playback stutter exactly while recordings were active.
        # Spacing semantics are unchanged: reservations are ordered by lock
        # acquisition and each slot is at least `interval` after the previous.
        async with self._rate_limiter:
            now = asyncio.get_event_loop().time()
            if is_heavy:
                interval = self._upload_interval
                last = self._last_upload_time
                ready_at = max(last + interval, now)
                self._last_upload_time = ready_at
            else:
                interval = self._min_api_interval
                last = self._last_api_time
                ready_at = max(last + interval, now)
                self._last_api_time = ready_at
            wait = ready_at - now
        if wait > 0:
            await asyncio.sleep(wait)

    async def _request_with_retry(self, method: str, url_path: str, **kwargs) -> httpx.Response:
        url = f"{self._api_base}{url_path}"
        backoff = _RETRY_BACKOFF
        attempts = 0
        max_attempts = self._max_retries

        is_heavy = any(x in url_path for x in ("sendDocument", "sendPhoto"))

        while True:
            attempts += 1
            await self._wait_for_rate_limit(is_heavy)
            masked_url = self._redact_url(url)
            try:
                response = await self._client.request(method, url, **kwargs)

                if response.status_code == 429:
                    retry_after = 1.0
                    try:
                        resp_json = response.json()
                        retry_after = float(resp_json.get("parameters", {}).get("retry_after", 1.0))
                    except Exception:
                        pass

                    log.warning(
                        "telegram.rate_limit",
                        url=masked_url,
                        retry_after=retry_after,
                        attempt=attempts,
                    )
                    await asyncio.sleep(min(retry_after, 60.0))
                    if attempts < max_attempts:
                        continue
                    response.raise_for_status()

                elif response.status_code == 413:
                    log.error("telegram.payload_too_large", url=masked_url, status_code=413)
                    response.raise_for_status()

                elif response.status_code >= 500:
                    log.warning(
                        "telegram.server_error",
                        url=masked_url,
                        status_code=response.status_code,
                        attempt=attempts,
                    )
                    if attempts < max_attempts:
                        sleep_time = _retry_backoff_delay(attempts, backoff)
                        await asyncio.sleep(sleep_time)
                        continue
                    response.raise_for_status()

                else:
                    if response.status_code == 400:
                        try:
                            resp_json = response.json()
                            if not resp_json.get("ok"):
                                description = resp_json.get("description", "")
                                if "file is too big" in description.lower() or "too big" in description.lower():
                                    raise TelegramFileTooBigError(f"Telegram file too big: {description}")
                        except ValueError:
                            pass

                    response.raise_for_status()
                    return response

            except httpx.TransportError as e:
                log.warning(
                    "telegram.transport_error",
                    url=masked_url,
                    error=str(e),
                    attempt=attempts,
                )
                if attempts < max_attempts:
                    sleep_time = _retry_backoff_delay(attempts, backoff)
                    await asyncio.sleep(sleep_time)
                    continue
                raise e

    async def send_document(
        self,
        file_path: str,
        filename: str,
        content_type: str = "video/mp2t",
        chat_id: str | None = None,
        bot_token: str | None = None,
    ) -> dict:
        """Upload one file as a Telegram document."""
        chosen_token = bot_token or self._next_token()
        chosen_chat_id = chat_id or self._chat_id
        url = f"{self._api_base}/bot{chosen_token}/sendDocument"
        masked_url = self._redact_url(url)
        backoff = _RETRY_BACKOFF
        expected_size = await asyncio.to_thread(os.path.getsize, file_path)

        last_exc: Exception | None = None
        last_retry_after: float | None = None
        # _upload_slots used to be created in __init__ and never acquired: the
        # only real cap lived in each caller. Hold a client-wide slot for the
        # whole upload (including retry waits) so a future un-semaphored caller
        # cannot multiply in-flight multipart uploads and blow the 1 GB budget.
        async with self._upload_slots:
            for attempt in range(1, self._max_retries + 1):
                await self._wait_for_rate_limit(is_heavy=True)
                try:
                    with open(file_path, "rb") as fh:
                        response = await self._client.post(
                            url,
                            files={"document": (filename, fh, content_type)},
                            data={
                                "chat_id": chosen_chat_id,
                                "disable_notification": "true",
                                # P3 fix: thumbnail WebP khiến Telegram tự nhận dạng là
                                # ảnh và RE-ENCODE thành photo -> response không có
                                # 'document' -> finalize raise -> bản ghi KHÔNG hiện
                                # trên /recordings. Tắt content-type detection để MỌI
                                # file (ts/m3u8/webp/jpg) đều lưu nguyên dạng document.
                                "disable_content_type_detection": "true",
                            },
                        )

                    if response.status_code == 429:
                        retry_after = 1.0
                        try:
                            retry_after = float(
                                response.json().get("parameters", {}).get("retry_after", 1.0)
                            )
                        except Exception:
                            pass
                        last_retry_after = retry_after
                        log.warning(
                            "telegram.rate_limit",
                            url=masked_url,
                            retry_after=retry_after,
                            attempt=attempt,
                        )
                        self._note_rate_limited(retry_after)
                        # Flood wait dai (con > mot chu ky nghi cua retry loop) la
                        # gioi han cap TAI KHOAN: ngu 60s roi gui lai ca file chi
                        # de nhan them 429 — voi retry_after hang nghin giay thi
                        # 5 lan thu = 5 lan upload That vat + 5 phut treo moi cuoc
                        # goi, trong khi ket qua khong doi. Dam lai ngay cho caller
                        # (finalize pause, API tra 429 cho edge) quyet dinh nghi.
                        if retry_after > 60.0:
                            raise TelegramFloodWaitError(
                                f"sendDocument flood-limited (retry_after={retry_after:.0f}s)",
                                retry_after=retry_after,
                            )
                        await asyncio.sleep(min(retry_after, 60.0))
                        last_exc = RuntimeError(f"429 rate limited (retry_after={retry_after})")
                        continue

                    if response.status_code >= 500:
                        log.warning(
                            "telegram.server_error",
                            url=masked_url,
                            status_code=response.status_code,
                            attempt=attempt,
                        )
                        await asyncio.sleep(_retry_backoff_delay(attempt, backoff))
                        last_exc = RuntimeError(f"telegram {response.status_code}")
                        continue

                    response.raise_for_status()
                    result = response.json()
                    if not result.get("ok"):
                        raise ValueError(f"Telegram upload failed: {result.get('description')}")

                    doc = result["result"].get("document")
                    if not doc:
                        raise ValueError(
                            "Telegram response has no 'document': the file was probably"
                            " re-encoded as video/photo. Send .ts/.m3u8 as documents only."
                        )

                    # Trust nothing: a truncated upload still returns ok=true.
                    actual = int(doc.get("file_size") or 0)
                    if actual != expected_size:
                        raise ValueError(
                            f"Telegram stored {actual} bytes but the local file is"
                            f" {expected_size} bytes ({filename}); treating as a failed upload"
                        )

                    self._note_upload_ok()
                    return {
                        "file_id": doc["file_id"],
                        "message_id": result["result"]["message_id"],
                        "chat_id": str(chosen_chat_id),
                        "file_size": actual,
                    }

                except httpx.TransportError as exc:
                    log.warning(
                        "telegram.transport_error", url=masked_url, error=str(exc), attempt=attempt
                    )
                    last_exc = exc
                    await asyncio.sleep(backoff[min(attempt - 1, len(backoff) - 1)])

        # Het so lan thu: neu nguyen nhan cuoi cung van la 429 thi day la FLOOD
        # WAIT cua tai khoan bot (co the keo dai hang gio) — nem loi rieng de
        # caller (finalize) tam dung thay vi dem nhu mot lan that bai.
        if last_retry_after is not None:
            raise TelegramFloodWaitError(
                f"sendDocument flood-limited (retry_after={last_retry_after:.0f}s)",
                retry_after=last_retry_after,
            )
        raise last_exc or RuntimeError(f"sendDocument exhausted retries for {filename}")

    async def get_file_path(self, file_id: str) -> str:
        response = await self._request_with_retry(
            "POST",
            f"/bot{self._token}/getFile",
            json={"file_id": file_id},
        )
        result = response.json()
        if not result.get("ok"):
            raise ValueError(f"Telegram getFile failed: {result.get('description')}")
        return result["result"]["file_path"]

    async def stream_file(self, file_path: str, chunk_size: int = 65536) -> AsyncIterator[bytes]:
        # Khi telegram-bot-api chạy ở chế độ --local và share volume, file_path là đường dẫn tuyệt đối
        # trên ổ đĩa. Đọc trực tiếp từ đĩa giúp 0-latency, không tốn tài nguyên mạng và tránh lỗi 404.
        if os.path.isabs(file_path) and os.path.exists(file_path):
            f = await asyncio.to_thread(open, file_path, "rb")
            try:
                # Đọc đĩa cục bộ dùng chunk 256KB cho hiệu năng I/O cao
                while True:
                    chunk = await asyncio.to_thread(f.read, 262144)
                    if not chunk:
                        break
                    yield chunk
            finally:
                await asyncio.to_thread(f.close)
            return

        # Khi không có sẵn trên local disk (hoặc dùng remote Bot API), tải qua HTTP.
        # Local Bot API trả file_path TUYỆT ĐỐI ("/var/lib/telegram-bot-api/...").
        # Đường dẫn /file/bot<token>/ được hiểu là TƯƠNG ĐỐI trong data dir, nên
        # phải bỏ prefix data dir rồi mới lstrip("/") — nếu không server tìm
        # <data_dir>/var/lib/... và trả 404 cho mọi segment (playback gãy giữa chừng).
        # Dùng chunk 64KB để TTFB đến trình duyệt nhanh nhất có thể, hls.js progressive demux ngay!
        # Bot API file paths are POSIX-style regardless of host OS.
        # For local mode getFile returns e.g.
        #   /var/lib/telegram-bot-api/<bot_id>/documents/file_0.ts
        # The HTTP route /file/bot<token>/<path> is resolved relative to the
        # server's data dir AND its per-bot dir, so the correct path is only
        # "documents/file_0.ts" (both the data-dir and bot-id prefixes must be
        # removed). Keep other forms as fallbacks for differing server versions.
        candidates: list[str] = []
        if file_path.startswith("/") and self._bot_api_data_dir:
            prefix = self._bot_api_data_dir + "/"
            if file_path.startswith(prefix):
                rest = file_path[len(prefix):]
                # Strip the leading <bot_id>/ segment too.
                parts = rest.split("/", 1)
                if len(parts) == 2 and parts[0]:
                    candidates.append(parts[1].lstrip("/"))
                candidates.append(rest.lstrip("/"))
        candidates.append(file_path.lstrip("/"))
        # de-dupe while preserving order
        candidates = list(dict.fromkeys(candidates))

        last_exc: Exception | None = None
        for clean_path in candidates:
            url = f"{self._api_base}/file/bot{self._token}/{clean_path}"
            masked_url = url.replace(self._token, self._mask(self._token))
            try:
                async with self._client.stream("GET", url) as r:
                    r.raise_for_status()
                    async for chunk in r.aiter_bytes(chunk_size):
                        yield chunk
                return
            except httpx.HTTPStatusError as e:
                last_exc = e
                if e.response.status_code == 404 and len(candidates) > 1:
                    # Expected while probing alternate path forms (bare file_N vs
                    # documents/file_N, common after a local -> cloud Bot API move).
                    # The losing guess must not spam error logs; the next candidate
                    # normally succeeds.
                    log.debug("telegram.download_path_miss", url=masked_url, status_code=404)
                    continue
                log.error("telegram.download_failed", url=masked_url, status_code=e.response.status_code)
                raise
            except httpx.TransportError as e:
                last_exc = e
                log.error("telegram.download_transport_error", url=masked_url, error=str(e))
                raise
        if last_exc is not None:
            raise last_exc

    async def delete_message(self, chat_id: str, message_id: int) -> bool:
        try:
            response = await self._request_with_retry(
                "POST",
                f"/bot{self._token}/deleteMessage",
                json={"chat_id": chat_id, "message_id": message_id},
            )
            result = response.json()
            return bool(result.get("ok"))
        except httpx.HTTPStatusError as e:
            try:
                resp_json = e.response.json()
                desc = resp_json.get("description", "").lower()
                if (
                    "message to delete not found" in desc
                    or "message can't be deleted" in desc
                    or "message not found" in desc
                    or "chat not found" in desc
                ):
                    return True
            except Exception:
                pass
            if e.response.status_code == 400:
                # 400 Bad Request on deleteMessage means message was already removed or invalid id. Treat as deleted.
                return True
            log.warning("telegram.delete_message_failed", chat_id=chat_id, message_id=message_id, error=str(e))
            return False
        except Exception as e:
            log.warning("telegram.delete_message_failed", chat_id=chat_id, message_id=message_id, error=str(e))
            return False

    async def delete_messages(
        self, chat_id: int | str, message_ids: list[int]
    ) -> dict[int, tuple[bool, str | None]]:
        results: dict[int, tuple[bool, str | None]] = {}
        if not message_ids:
            return results

        if not self._delete_messages_supported:
            for msg_id in message_ids:
                ok = await self.delete_message(chat_id, msg_id)
                results[msg_id] = (ok, None if ok else "deleteMessages not supported")
            return results

        chunks = [message_ids[i:i + 100] for i in range(0, len(message_ids), 100)]
        for chunk in chunks:
            try:
                response = await self._request_with_retry(
                    "POST",
                    f"/bot{self._token}/deleteMessages",
                    json={"chat_id": chat_id, "message_ids": chunk},
                )
                res_json = response.json()
                if res_json.get("ok"):
                    for msg_id in chunk:
                        results[msg_id] = (True, None)
                else:
                    desc = res_json.get("description", "Unknown error")
                    if _is_method_unsupported(desc, response.status_code):
                        if not self._delete_messages_warned:
                            log.warning("telegram.delete_messages_not_supported", desc=desc)
                            self._delete_messages_warned = True
                        self._delete_messages_supported = False

                    for msg_id in chunk:
                        ok = await self.delete_message(chat_id, msg_id)
                        results[msg_id] = (ok, None if ok else desc)
            except Exception as e:
                desc = str(e)
                status_code = None
                if isinstance(e, httpx.HTTPStatusError):
                    status_code = e.response.status_code
                    try:
                        resp_data = e.response.json()
                        desc = resp_data.get("description", desc)
                    except Exception:
                        pass

                if _is_method_unsupported(desc, status_code):
                    if not self._delete_messages_warned:
                        log.warning("telegram.delete_messages_not_supported", error=desc)
                        self._delete_messages_warned = True
                    self._delete_messages_supported = False

                for msg_id in chunk:
                    ok = await self.delete_message(chat_id, msg_id)
                    results[msg_id] = (ok, None if ok else desc)

        return results

    async def get_me(self, bot_token: str | None = None) -> dict:
        """Retrieves information about the bot."""
        token = bot_token or self._token
        resp = await self._request_with_retry("GET", f"/bot{token}/getMe")
        resp.raise_for_status()
        return resp.json().get("result", {})

    async def get_chat(self, chat_id: str, bot_token: str | None = None) -> dict:
        """Retrieves basic information about a chat or channel."""
        token = bot_token or self._token
        resp = await self._request_with_retry("POST", f"/bot{token}/getChat", json={"chat_id": chat_id})
        resp.raise_for_status()
        return resp.json().get("result", {})

    async def send_message(self, chat_id: str, text: str, bot_token: str | None = None) -> dict:
        """Sends a text message to a chat or channel."""
        token = bot_token or self._token
        resp = await self._request_with_retry("POST", f"/bot{token}/sendMessage", json={"chat_id": chat_id, "text": text})
        resp.raise_for_status()
        return resp.json().get("result", {})
