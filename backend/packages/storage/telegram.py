"""Telegram Bot storage backend."""
from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, NamedTuple

from sqlalchemy import func, select, update

from packages.core.hls import is_safe_hls_init
from packages.core.logging import _mask_string, get_logger
from packages.core.settings import Settings
from packages.db.models import TelegramObject
from packages.db.session import (
    retry_on_sqlite_busy,
    session_scope,
    storage_key_prefix_filter,
    write_session_scope,
)
from packages.media_errors import SubprocessFailedError, SubprocessTimeoutError
from packages.storage import cache_accounting
from packages.storage.base import UploadResult
from packages.storage.signing import SignedUrlMixin
from packages.storage.telegram_client import TelegramCircuitOpenError, TelegramClient
from packages.storage.telegram_splitter import split_oversized_segment

log = get_logger(__name__)


_UPLOAD_RESOLVE_TASKS: set[asyncio.Task[None]] = set()
_UPLOAD_RESOLVE_SEM = asyncio.Semaphore(2)


async def _resolve_after_upload(
    client: TelegramClient, key: str, file_id: str, size: int
) -> None:
    """Persist file_path for a freshly uploaded object, off the playback path.

    Prod measurement: the first view of an archived segment spends
    resolve_ms=2292.9 of total_ms=2296.0 with lock_wait_ms=0 -- the whole cost is the
    getFile round trip, not disk or locking. With a local Bot API server the resolved
    path is permanent (is_permanent_local), so paying it once here turns every later
    seek into a ~5ms local read instead of a ~2.3s round trip.
    """
    async with _UPLOAD_RESOLVE_SEM:
        try:
            file_path = await client.get_file_path(file_id)
            if not file_path:
                return
            token = client.known_token_for_file(file_id=file_id)
            if token:
                client._remember_resolved_file_path(
                    file_id, token, file_path, file_size=size
                )
            expires = datetime.now(UTC) + timedelta(hours=1)

            async def _persist() -> None:
                async with write_session_scope() as session:
                    await session.execute(
                        update(TelegramObject)
                        .where(
                            TelegramObject.storage_key == key,
                            TelegramObject.file_path_cache.is_(None),
                        )
                        .values(file_path_cache=file_path, file_path_expires_at=expires)
                    )

            await retry_on_sqlite_busy(_persist, attempts=3, base_delay_seconds=0.15)
        except Exception as exc:  # noqa: BLE001 - warming must never break upload
            log.debug("telegram.upload_resolve_skipped", key=key, error=str(exc))


def _schedule_upload_resolve(
    client: TelegramClient, key: str, file_id: str, size: int
) -> None:
    """Bounded fire-and-forget so a slow getFile can never stall the upload pipeline."""
    if len(_UPLOAD_RESOLVE_TASKS) >= 64:
        log.warning("telegram.upload_resolve_saturated", key=key)
        return
    task = asyncio.create_task(_resolve_after_upload(client, key, file_id, size))
    _UPLOAD_RESOLVE_TASKS.add(task)
    task.add_done_callback(_UPLOAD_RESOLVE_TASKS.discard)


async def _get_duration(path: str, *, timeout: float = 60.0) -> float:
    """Probe duration cua mot segment; tra ve 0.0 khi khong doc duoc."""
    cmd = [
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", "-i", path,
    ]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except TimeoutError:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise SubprocessTimeoutError(f"ffprobe timed out after {timeout:.0f}s on {path}") from None
    except BaseException:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise
    raw = out.decode().strip()
    if proc.returncode != 0 and not raw:
        raise SubprocessFailedError(f"ffprobe failed ({proc.returncode}) on {path}")
    try:
        return float(raw)
    except ValueError:
        return 0.0


def _rewrite_manifest_on_split(manifest_path: str, orig_name: str, parts: list[tuple[str, float]]):
    if not os.path.exists(manifest_path):
        return
    with open(manifest_path, encoding="utf-8") as f:
        content = f.read()

    lines = content.splitlines()
    new_lines = []
    for line in lines:
        if line.strip() == orig_name:
            if new_lines and new_lines[-1].startswith("#EXTINF:"):
                new_lines.pop()
                for part_name, part_dur in parts:
                    new_lines.append(f"#EXTINF:{part_dur:.6f},")
                    new_lines.append(part_name)
            else:
                new_lines.append(line)
        else:
            new_lines.append(line)

    with open(manifest_path, "w", encoding="utf-8") as f:
        f.write("\n".join(new_lines) + "\n")


def _calc_sha256_sync(file_path: str) -> str:
    sha = hashlib.sha256()
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            sha.update(chunk)
    return sha.hexdigest()


_SQLITE_BIND_CHUNK = 500


def _purge_cache_paths_sync(paths: list[str]) -> list[tuple[str, str]]:
    """Remove local cache files in a single worker-thread pass."""
    errors: list[tuple[str, str]] = []
    for cache_path in paths:
        try:
            os.remove(cache_path)
            cache_accounting.unregister(cache_path)
        except FileNotFoundError:
            continue
        except Exception as exc:  # noqa: BLE001 - archive deletion remains best-effort
            errors.append((cache_path, type(exc).__name__))
    return errors


class _PendingDelete(NamedTuple):
    row_id: uuid.UUID
    storage_key: str
    file_id: str | None
    chat_id: int | str | None
    message_id: int | None
    bot_id: str | None = None


class TelegramStorage(SignedUrlMixin):
    supports_local_path: bool = False

    # Bot API getFile refuses anything above 20 MB. 18 leaves margin for the
    # mpegts muxer overhead that ffmpeg adds when re-segmenting.
    MAX_OBJECT_BYTES: int = 18 * 1024 * 1024

    def __init__(self, settings: Settings):
        self.settings = settings
        self._secret = (self.settings.secret_key or "change-me").encode("utf-8")
        self._expiry = self.settings.s3_presign_expiry_seconds
        self.client = TelegramClient(self.settings)
        self.cache_dir = self.settings.telegram_cache_dir

    def cache_path_for(self, key: str) -> str:
        """Public alias for cached file path on disk (`cache_dir/<key>`)."""
        return self._get_cache_path(key)

    def _get_cache_path(self, key: str) -> str:
        """Cache layout MIRRORS the storage key: ``cache_dir/<key>``."""
        return os.path.join(self.cache_dir, *self._safe_key_parts(key))

    @staticmethod
    def _safe_key_parts(key: str) -> list[str]:
        """Validate a storage key before it becomes a filesystem path."""
        clean = key.strip("/")
        if not clean or "\\" in clean:
            raise ValueError(f"unsafe storage key: {key!r}")
        parts = clean.split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise ValueError(f"unsafe storage key: {key!r}")
        return parts

    async def ensure_bucket(self) -> None:
        await asyncio.to_thread(os.makedirs, self.cache_dir, exist_ok=True)

    async def _write_telegram_object(self, key, mutate, *, create=None):
        """Idempotent upsert of one telegram_objects row under contention.

        BEGIN IMMEDIATE (write_session_scope) takes the reserved lock up
        front so busy_timeout applies; a DEFERRED select-then-write instead
        fails instantly with SQLITE_BUSY_SNAPSHOT when another writer commits
        between the SELECT and the INSERT/UPDATE (prod 2027-01-02: segment
        uploads 500ing with 'database is locked' despite busy_timeout=10s).
        The whole unit retries with jitter; storage_key is unique so replay
        after rollback cannot duplicate the row. ``mutate(obj)`` returns
        False to abort without writing. Returns True when a row was written.
        """
        async def _once() -> bool:
            async with write_session_scope() as session:
                obj = (
                    await session.execute(
                        select(TelegramObject).where(TelegramObject.storage_key == key)
                    )
                ).scalar_one_or_none()
                if obj is None:
                    if create is None:
                        return False
                    obj = TelegramObject(storage_key=key, **create)
                if mutate(obj) is False:
                    return False
                session.add(obj)
                return True

        return await retry_on_sqlite_busy(
            _once, attempts=5, base_delay_seconds=0.15, max_delay_seconds=2.0
        )

    async def _record_upload_failure(
        self,
        key: str,
        error: BaseException,
        *,
        size: int | None = None,
        content_type: str | None = None,
        sha: str | None = None,
    ) -> None:
        """Persist failed attempt accounting so reconcile stops retrying forever."""
        if isinstance(error, TelegramCircuitOpenError):
            # Fail-fast: no HTTP attempt was made for this key. Recording a
            # per-segment DB failure here turns one systemic outage into a
            # write storm across every queued segment.
            return
        def _mutate(obj) -> None:
            obj.state = "failed"
            obj.attempts = (obj.attempts or 0) + 1
            obj.last_error = _mask_string(str(error))[:500]

        try:
            await self._write_telegram_object(
                key,
                _mutate,
                create=(
                    {"size_bytes": size or 0, "content_type": content_type, "sha256": sha}
                    if content_type
                    else None
                ),
            )
        except Exception as exc:  # noqa: BLE001 - failure accounting must not mask original error
            log.warning("telegram.record_failure_failed", key=key, error=str(exc))

    async def _update_r2_state(
        self,
        key: str,
        state: str,
        *,
        err: str | None = None,
        increment_attempt: bool = False,
    ) -> None:
        """Persist R2 segment mirror bookkeeping without ever failing the upload."""
        def _mutate(obj) -> None:
            obj.r2_state = state
            if state == "mirrored":
                obj.r2_mirrored_at = datetime.now(UTC)
                obj.r2_last_error = None
            elif err:
                obj.r2_last_error = _mask_string(err)[:500]
            if increment_attempt:
                obj.r2_attempts = int(obj.r2_attempts or 0) + 1

        try:
            await self._write_telegram_object(key, _mutate)
        except Exception as exc:  # noqa: BLE001 - bookkeeping must not break upload
            log.debug("telegram.r2_state_update_failed", key=key, state=state, error=str(exc))

    async def _upload_single(
        self,
        path: str,
        key: str,
        content_type: str,
        size: int | None = None,
        sha: str | None = None,
        chat_id: str | None = None,
        bot_token: str | None = None,
    ) -> UploadResult:
        from packages.storage.r2_offload import (
            get_r2_segments_mode,
            is_r2_configured,
            is_r2_early_segment_key,
            is_r2_segment_key,
            mirror_early_segment_to_r2,
        )

        filename = key.rsplit("/", 1)[-1]
        is_media_seg = key.lower().endswith((".ts", ".m4s")) or is_safe_hls_init(filename)
        r2_mode = get_r2_segments_mode(self.settings)
        r2_configured = is_r2_configured(self.settings)
        if size is None:
            size = await asyncio.to_thread(os.path.getsize, path)
        if sha is None:
            sha = None if is_media_seg else await asyncio.to_thread(_calc_sha256_sync, path)

        if not is_media_seg:
            def _mark_uploading(obj) -> None:
                obj.size_bytes = size
                obj.sha256 = sha
                obj.content_type = content_type
                obj.state = "uploading"

            await self._write_telegram_object(
                key, _mark_uploading, create={"content_type": content_type}
            )

        try:
            send_kwargs: dict[str, str] = {}
            archive_chats = getattr(self.client, "_archive_chats", []) or []
            chosen_chat_id = chat_id
            if chosen_chat_id is None and len(archive_chats) > 1:
                chosen_chat_id = self.client.choose_chat_id(key)
            if chosen_chat_id is not None:
                send_kwargs["chat_id"] = chosen_chat_id
            if bot_token is not None:
                send_kwargs["bot_token"] = bot_token
            res_dict = await self.client.send_document(
                path, filename, content_type, **send_kwargs
            )

            # The segment is already on Telegram here: losing this row to a
            # lock error orphans the footage, so the upsert retries under
            # contention instead of failing the upload (see helper).
            def _mark_uploaded(obj) -> None:
                obj.size_bytes = size
                obj.sha256 = sha
                obj.content_type = content_type
                obj.file_id = res_dict["file_id"]
                obj.message_id = res_dict["message_id"]
                obj.chat_id = res_dict.get("chat_id") or chosen_chat_id or self.client._chat_id
                uploaded_bot_id = res_dict.get("bot_id")
                if uploaded_bot_id:
                    obj.bot_id = str(uploaded_bot_id)
                obj.state = "uploaded"
                if r2_mode == "full" and r2_configured and is_r2_segment_key(key):
                    obj.r2_state = "pending"
                    obj.r2_last_error = None

            await self._write_telegram_object(
                key, _mark_uploaded, create={"content_type": content_type}
            )

            # Resolve file_path once, here at upload time, so playback never pays for
            # it. Kill switch: TELEGRAM_RESOLVE_ON_UPLOAD=0.
            if os.environ.get("TELEGRAM_RESOLVE_ON_UPLOAD", "1").lower() not in (
                "0", "false", "no",
            ):
                _schedule_upload_resolve(self.client, key, res_dict["file_id"], size)

            early_limit = max(
                0, int(getattr(self.settings, "telegram_early_cache_segments", 3))
            )
            early_segments = tuple(
                f"seg_{i:05d}.{ext}" for i in range(early_limit) for ext in ("ts", "m4s")
            )
            if (
                key.endswith((".webp", ".jpg", ".jpeg", ".png", ".m3u8"))
                or is_safe_hls_init(filename)
                or (early_segments and key.endswith(early_segments))
            ):
                partial_path = ""
                try:
                    cache_path = self._get_cache_path(key)
                    await asyncio.to_thread(
                        os.makedirs, os.path.dirname(cache_path), exist_ok=True
                    )
                    # Atomic write: Pingora serves /data/tg-cache directly without
                    # locking, so never expose a half-copied segment at cache_path.
                    partial_path = f"{cache_path}.{uuid.uuid4().hex}.partial"
                    await asyncio.to_thread(shutil.copyfile, path, partial_path)
                    await asyncio.to_thread(os.replace, partial_path, cache_path)
                    await asyncio.to_thread(cache_accounting.register, cache_path)
                except OSError as exc:
                    log.warning("telegram.cache_warm_copy_failed", key=key, error=str(exc))
                finally:
                    if partial_path and await asyncio.to_thread(os.path.exists, partial_path):
                        try:
                            await asyncio.to_thread(os.remove, partial_path)
                        except OSError:
                            pass

            # Legacy "early" mode: await mirror of the first N HLS segments at upload.
            # "full" mode only marks the row pending above; the worker loop mirrors
            # every segment/init in the background off the critical upload path.
            r2_hot_limit = int(getattr(self.settings, "r2_offload_early_segments", 2) or 0)
            if (
                r2_mode == "early"
                and r2_configured
                and r2_hot_limit > 0
                and is_r2_early_segment_key(key, r2_hot_limit)
            ):
                r2_ok = False
                r2_err: str | None = None
                try:
                    r2_ok = await mirror_early_segment_to_r2(self.settings, path, key)
                    if not r2_ok:
                        r2_err = "mirror_early_segment_to_r2 returned False"
                except Exception as exc:  # noqa: BLE001
                    r2_err = str(exc)
                    log.debug("telegram.r2_early_mirror_skipped", key=key, error=str(exc))
                await self._update_r2_state(
                    key,
                    "mirrored" if r2_ok else "failed",
                    err=r2_err,
                    increment_attempt=not r2_ok,
                )

            return UploadResult(key=key, size_bytes=size)
        except Exception as e:
            await self._record_upload_failure(key, e)
            raise

    async def _mark_key_uploaded(self, key: str, size: int, sha_orig: str | None) -> None:
        def _mutate(obj) -> None:
            obj.state = "uploaded"
            obj.size_bytes = size
            obj.sha256 = sha_orig

        await self._write_telegram_object(key, _mutate)

    async def upload_file(
        self,
        path: str,
        key: str,
        content_type: str,
        chat_id: str | None = None,
        bot_token: str | None = None,
        **kwargs: Any,
    ) -> UploadResult:
        filename = key.rsplit("/", 1)[-1]
        size = await asyncio.to_thread(os.path.getsize, path)
        skip_sha = key.lower().endswith((".ts", ".m4s")) or is_safe_hls_init(filename)
        sha = None if skip_sha else await asyncio.to_thread(_calc_sha256_sync, path)

        if sha is not None and not (chat_id or bot_token):
            archive_chats = getattr(self.client, "_archive_chats", []) or []
            target_chat_id = (
                self.client.choose_chat_id(key)
                if len(archive_chats) > 1
                else getattr(self.client, "_chat_id", None)
            )
            dedup_filters = [
                TelegramObject.sha256 == sha,
                TelegramObject.size_bytes == size,
                TelegramObject.state == "uploaded",
                TelegramObject.file_id.isnot(None),
            ]
            if target_chat_id:
                dedup_filters.append(TelegramObject.chat_id == target_chat_id)
            async with session_scope() as session:
                stmt = select(TelegramObject).where(*dedup_filters).limit(1)
                existing = (await session.execute(stmt)).scalar_one_or_none()
                existing_values = (
                    (existing.file_id, existing.message_id, existing.chat_id, existing.bot_id)
                    if existing
                    else None
                )
            if existing_values:
                def _dedup(obj) -> None:
                    obj.file_id, obj.message_id, obj.chat_id, obj.bot_id = existing_values
                    obj.size_bytes = size
                    obj.sha256 = sha
                    obj.content_type = content_type
                    obj.state = "uploaded"

                await self._write_telegram_object(
                    key, _dedup, create={"content_type": content_type}
                )
                log.info("telegram.deduplicated", key=key, sha256=sha)
                return UploadResult(key=key, size_bytes=size)

        if size > self.MAX_OBJECT_BYTES and key.endswith(".ts"):
            def _mark_uploading(obj) -> None:
                obj.size_bytes = size
                obj.sha256 = sha
                obj.content_type = content_type
                obj.state = "uploading"

            await self._write_telegram_object(
                key, _mark_uploading, create={"content_type": content_type}
            )

            try:
                return await self._split_oversized_segment(
                    path, key, content_type, sha, chat_id=chat_id, bot_token=bot_token
                )
            except Exception as e:
                # Split/upload failures happen before `_upload_single` on the
                # original key, so account for them here or reconcile retries
                # the same oversized segment forever (attempts stays 0).
                await self._record_upload_failure(key, e)
                raise

        return await self._upload_single(
            path, key, content_type, size=size, sha=sha, chat_id=chat_id, bot_token=bot_token
        )

    async def _split_oversized_segment(
        self,
        path: str,
        key: str,
        content_type: str,
        sha_orig: str | None = None,
        *,
        chat_id: str | None = None,
        bot_token: str | None = None,
    ) -> UploadResult:
        split_timeout = float(getattr(self.settings, "ffmpeg_remux_timeout_seconds", 3600.0) or 3600.0)
        return await split_oversized_segment(
            path,
            key,
            content_type,
            sha_orig,
            max_object_bytes=self.MAX_OBJECT_BYTES,
            split_timeout=split_timeout,
            get_duration_fn=_get_duration,
            rewrite_manifest_fn=_rewrite_manifest_on_split,
            upload_single_fn=self._upload_single,
            mark_uploaded_fn=self._mark_key_uploaded,
            chat_id=chat_id,
            bot_token=bot_token,
        )

    async def _delete_remote_if_orphaned(self, session, obj) -> None:
        if not (obj.file_id and obj.message_id and obj.chat_id):
            return
        stmt = select(func.count(TelegramObject.id)).where(
            TelegramObject.file_id == obj.file_id,
            TelegramObject.id != obj.id,
            TelegramObject.state != "deleted",
        )
        others = (await session.execute(stmt)).scalar() or 0
        if others == 0:
            await self.client.delete_message(obj.chat_id, obj.message_id)

    async def _remove_cache_entry(self, key: str) -> None:
        await self._remove_cache_entries_batch([key])

    async def _remove_cache_entries_batch(self, keys: list[str]) -> None:
        clean_keys = [k for k in keys if k]
        if clean_keys:
            try:
                from apps.api.routers._telegram_media import invalidate_tg_obj_mem_cache

                invalidate_tg_obj_mem_cache(self.cache_dir, clean_keys)
            except Exception:  # noqa: BLE001 - worker/standalone callers may not import api routers
                pass
        paths = list(dict.fromkeys(self._get_cache_path(k) for k in clean_keys))
        if not paths:
            return
        errors = await asyncio.to_thread(_purge_cache_paths_sync, paths)
        for cache_path, err_type in errors[:5]:
            log.warning(
                "telegram.cache_delete_failed",
                cache_path=cache_path,
                error_type=err_type,
            )

    async def _flush_object_delete_results(
        self,
        success_row_ids: list[uuid.UUID],
        failed_by_err: dict[str, list[uuid.UUID]],
    ) -> None:
        if not success_row_ids and not failed_by_err:
            return
        now = datetime.now(UTC)
        async with write_session_scope() as session:
            if success_row_ids:
                uniq_ok = list(dict.fromkeys(success_row_ids))
                for start in range(0, len(uniq_ok), _SQLITE_BIND_CHUNK):
                    sub = uniq_ok[start : start + _SQLITE_BIND_CHUNK]
                    await session.execute(
                        update(TelegramObject)
                        .where(TelegramObject.id.in_(sub))
                        .values(state="deleted", updated_at=now)
                    )
            for err_msg, err_ids in failed_by_err.items():
                uniq_err = list(dict.fromkeys(err_ids))
                for start in range(0, len(uniq_err), _SQLITE_BIND_CHUNK):
                    sub = uniq_err[start : start + _SQLITE_BIND_CHUNK]
                    await session.execute(
                        update(TelegramObject)
                        .where(TelegramObject.id.in_(sub))
                        .values(
                            attempts=TelegramObject.attempts + 1,
                            last_error=err_msg,
                            updated_at=now,
                        )
                    )

    async def _delete_object_rows(self, pending_objects: list[_PendingDelete]) -> None:
        if not pending_objects:
            return

        # Deduplicate pending items by row_id to avoid double-counting local refs.
        deduped_by_id: dict[uuid.UUID, _PendingDelete] = {}
        for item in pending_objects:
            deduped_by_id[item.row_id] = item
        unique_pending = list(deduped_by_id.values())

        file_ids = list({o.file_id for o in unique_pending if o.file_id})
        total_ref_counts: dict[str, int] = {}
        if file_ids:
            async with session_scope() as session:
                for start in range(0, len(file_ids), _SQLITE_BIND_CHUNK):
                    batch_fids = file_ids[start : start + _SQLITE_BIND_CHUNK]
                    stmt_counts = (
                        select(TelegramObject.file_id, func.count(TelegramObject.id))
                        .where(
                            TelegramObject.file_id.in_(batch_fids),
                            TelegramObject.state != "deleted",
                        )
                        .group_by(TelegramObject.file_id)
                    )
                    for fid, cnt in (await session.execute(stmt_counts)).all():
                        if fid:
                            total_ref_counts[fid] = total_ref_counts.get(fid, 0) + int(cnt)

        await self._remove_cache_entries_batch([item.storage_key for item in unique_pending])

        # Mirror lifecycle follows the recording row: remove `hot/<key>` objects
        # for every deleted segment/init key (best-effort, no-op when R2 unset).
        try:
            from packages.storage.r2_offload import delete_r2_hot_segments_best_effort

            await delete_r2_hot_segments_best_effort(
                self.settings, *(item.storage_key for item in unique_pending)
            )
        except Exception as exc:  # noqa: BLE001 - archive deletion remains best-effort
            log.debug("telegram.r2_delete_skipped", error=str(exc))

        local_counts: dict[str, int] = {}
        for item in unique_pending:
            if item.file_id:
                local_counts[item.file_id] = local_counts.get(item.file_id, 0) + 1

        # Deduplicate remote targets by (chat_id, message_id) first so two rows
        # sharing a deduped Telegram message are deleted once using the owning bot.
        msg_groups: dict[tuple[str, int], list[_PendingDelete]] = {}
        msg_bot_id: dict[tuple[str, int], str | None] = {}
        non_orphan_ids: list[uuid.UUID] = []

        for item in unique_pending:
            if item.file_id:
                db_ref = total_ref_counts.get(item.file_id, 0)
                loc_ref = local_counts.get(item.file_id, 0)
                if db_ref - loc_ref == 0 and item.chat_id and item.message_id:
                    msg_key = (str(item.chat_id), int(item.message_id))
                    msg_groups.setdefault(msg_key, []).append(item)
                    if item.bot_id and not msg_bot_id.get(msg_key):
                        msg_bot_id[msg_key] = item.bot_id
                    elif msg_key not in msg_bot_id:
                        msg_bot_id[msg_key] = None
                    continue
            non_orphan_ids.append(item.row_id)

        if non_orphan_ids:
            await self._flush_object_delete_results(non_orphan_ids, {})

        if not msg_groups:
            return

        # Group unique remote messages by (chat_id, bot_id), then interleave 100-ID
        # chunks round-robin across buckets and execute chunks concurrently up to
        # `delete_telegram_concurrency`. This maximizes throughput both across
        # multi-bot/multi-chat pools AND within a single large recording / legacy chat.
        buckets: dict[tuple[str, str | None], dict[int, list[_PendingDelete]]] = {}
        for (chat_id_str, msg_id), items in msg_groups.items():
            bot_id = msg_bot_id.get((chat_id_str, msg_id))
            buckets.setdefault((chat_id_str, bot_id), {})[msg_id] = items

        per_bucket_chunks: list[
            list[tuple[str, str | None, list[int], dict[int, list[_PendingDelete]]]]
        ] = []
        for (chat_id_str, bot_id), msg_to_items in buckets.items():
            bot_token = self.client.token_for_bot_id(bot_id) if bot_id else None
            unique_msg_ids = list(msg_to_items.keys())
            bucket_work = [
                (chat_id_str, bot_token, unique_msg_ids[i : i + 100], msg_to_items)
                for i in range(0, len(unique_msg_ids), 100)
            ]
            if bucket_work:
                per_bucket_chunks.append(bucket_work)

        # Round-robin interleave so different (chat_id, bot_id) buckets share the
        # concurrency pool evenly instead of hammering one chat sequentially.
        work_items: list[tuple[str, str | None, list[int], dict[int, list[_PendingDelete]]]] = []
        max_rounds = max((len(b) for b in per_bucket_chunks), default=0)
        for round_idx in range(max_rounds):
            for bucket_work in per_bucket_chunks:
                if round_idx < len(bucket_work):
                    work_items.append(bucket_work[round_idx])

        concurrency = max(1, int(getattr(self.settings, "delete_telegram_concurrency", 4) or 4))
        sem = asyncio.Semaphore(concurrency)
        flush_lock = asyncio.Lock()
        pending_ok: list[uuid.UUID] = []
        pending_err: dict[str, list[uuid.UUID]] = {}

        async def _process_chunk(
            chat_id_str: str,
            bot_token: str | None,
            chunk: list[int],
            msg_to_items: dict[int, list[_PendingDelete]],
        ) -> None:
            async with sem:
                if bot_token:
                    delete_results = await self.client.delete_messages(
                        chat_id_str, chunk, bot_token=bot_token
                    )
                else:
                    delete_results = await self.client.delete_messages(chat_id_str, chunk)

            chunk_ok: list[uuid.UUID] = []
            chunk_err: dict[str, list[uuid.UUID]] = {}
            for msg_id in chunk:
                res = delete_results.get(msg_id, (False, "delete_messages failed"))
                if isinstance(res, tuple):
                    is_deleted, err_desc = res
                else:
                    is_deleted = bool(res)
                    err_desc = "delete_messages returned False" if not is_deleted else None

                associated_items = msg_to_items.get(msg_id, [])
                if is_deleted:
                    for item in associated_items:
                        chunk_ok.append(item.row_id)
                else:
                    err_msg = (err_desc or "delete_messages returned False")[:300]
                    err_bucket = chunk_err.setdefault(err_msg, [])
                    for item in associated_items:
                        err_bucket.append(item.row_id)
                        log.warning(
                            "telegram.delete_failed",
                            storage_key=item.storage_key,
                            message_id=item.message_id,
                            error=err_msg,
                        )

            to_flush_ok: list[uuid.UUID] = []
            to_flush_err: dict[str, list[uuid.UUID]] = {}
            async with flush_lock:
                pending_ok.extend(chunk_ok)
                for err_msg, rids in chunk_err.items():
                    pending_err.setdefault(err_msg, []).extend(rids)
                if (
                    len(pending_ok) >= _SQLITE_BIND_CHUNK
                    or sum(len(v) for v in pending_err.values()) >= _SQLITE_BIND_CHUNK
                ):
                    to_flush_ok = list(pending_ok)
                    to_flush_err = {k: list(v) for k, v in pending_err.items()}
                    pending_ok.clear()
                    pending_err.clear()

            if to_flush_ok or to_flush_err:
                await self._flush_object_delete_results(to_flush_ok, to_flush_err)

        if len(work_items) == 1:
            await _process_chunk(*work_items[0])
        else:
            await asyncio.gather(*(_process_chunk(*item) for item in work_items))

        if pending_ok or pending_err:
            await self._flush_object_delete_results(pending_ok, pending_err)

    async def delete_object_rows_by_ids(self, object_ids: list[uuid.UUID]) -> None:
        """Delete multiple TelegramObject rows (across one or many recordings) in one coalesced pass."""
        unique_ids = list(dict.fromkeys(object_ids))
        if not unique_ids:
            return
        pending_objects: list[_PendingDelete] = []
        async with session_scope() as session:
            for start in range(0, len(unique_ids), _SQLITE_BIND_CHUNK):
                batch_ids = unique_ids[start : start + _SQLITE_BIND_CHUNK]
                rows = (
                    await session.execute(
                        select(
                            TelegramObject.id,
                            TelegramObject.storage_key,
                            TelegramObject.file_id,
                            TelegramObject.chat_id,
                            TelegramObject.message_id,
                            TelegramObject.bot_id,
                        ).where(
                            TelegramObject.id.in_(batch_ids),
                            TelegramObject.state != "deleted",
                        )
                    )
                ).all()
                pending_objects.extend(
                    _PendingDelete(
                        row_id=r[0],
                        storage_key=r[1],
                        file_id=r[2],
                        chat_id=r[3],
                        message_id=r[4],
                        bot_id=r[5],
                    )
                    for r in rows
                )
        await self._delete_object_rows(pending_objects)

    async def delete_exact_keys(self, keys: list[str]) -> None:
        """Delete ONLY the exact specified storage keys (never wildcard `{prefix}/%`).

        Used by reference-safe GC when multiple per-user clips share a session prefix.
        """
        clean_keys = list(dict.fromkeys(k for k in keys if k))
        if not clean_keys:
            return
        await self._remove_cache_entries_batch(clean_keys)

        pending_objects: list[_PendingDelete] = []
        async with session_scope() as session:
            for start in range(0, len(clean_keys), _SQLITE_BIND_CHUNK):
                batch = clean_keys[start : start + _SQLITE_BIND_CHUNK]
                rows = (
                    await session.execute(
                        select(
                            TelegramObject.id,
                            TelegramObject.storage_key,
                            TelegramObject.file_id,
                            TelegramObject.chat_id,
                            TelegramObject.message_id,
                            TelegramObject.bot_id,
                        ).where(
                            TelegramObject.storage_key.in_(batch),
                            TelegramObject.state != "deleted",
                        )
                    )
                ).all()
                pending_objects.extend(
                    _PendingDelete(
                        row_id=r[0],
                        storage_key=r[1],
                        file_id=r[2],
                        chat_id=r[3],
                        message_id=r[4],
                        bot_id=r[5],
                    )
                    for r in rows
                )
        await self._delete_object_rows(pending_objects)

    async def delete(self, *keys: str) -> None:
        for key in keys:
            if not key:
                continue

            await self._remove_cache_entry(key)

            if key.endswith(".m3u8"):
                prefix = self.prefix_of(key)
                async with session_scope() as session:
                    stmt = select(
                        TelegramObject.id,
                        TelegramObject.storage_key,
                        TelegramObject.file_id,
                        TelegramObject.chat_id,
                        TelegramObject.message_id,
                        TelegramObject.bot_id,
                    ).where(
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/"),
                        TelegramObject.state != "deleted",
                    )
                    rows = (await session.execute(stmt)).all()
                    pending_objects = [
                        _PendingDelete(
                            row_id=r[0],
                            storage_key=r[1],
                            file_id=r[2],
                            chat_id=r[3],
                            message_id=r[4],
                            bot_id=r[5],
                        )
                        for r in rows
                    ]
                await self._delete_object_rows(pending_objects)
            else:
                try:
                    from packages.storage.r2_offload import delete_r2_hot_segments_best_effort

                    await delete_r2_hot_segments_best_effort(self.settings, key)
                except Exception as exc:  # noqa: BLE001 - best-effort cleanup
                    log.debug("telegram.r2_delete_skipped", key=key, error=str(exc))
                obj_id: uuid.UUID | None = None
                remote_target: tuple[str, int, str | None] | None = None
                async with session_scope() as session:
                    stmt = select(
                        TelegramObject.id,
                        TelegramObject.file_id,
                        TelegramObject.chat_id,
                        TelegramObject.message_id,
                        TelegramObject.bot_id,
                    ).where(
                        TelegramObject.storage_key == key,
                        TelegramObject.state != "deleted",
                    )
                    row = (await session.execute(stmt)).first()
                    if row:
                        obj_id = row[0]
                        file_id, chat_id, message_id, bot_id = row[1], row[2], row[3], row[4]
                        if file_id and message_id and chat_id:
                            others = (
                                await session.execute(
                                    select(func.count(TelegramObject.id)).where(
                                        TelegramObject.file_id == file_id,
                                        TelegramObject.id != obj_id,
                                        TelegramObject.state != "deleted",
                                    )
                                )
                            ).scalar() or 0
                            if others == 0:
                                remote_target = (str(chat_id), int(message_id), bot_id)

                if obj_id is not None:
                    # Perform network I/O outside SQLite transaction scope.
                    if remote_target is not None:
                        tok = self.client.token_for_bot_id(remote_target[2]) if remote_target[2] else None
                        if tok:
                            await self.client.delete_message(
                                remote_target[0], remote_target[1], bot_token=tok
                            )
                        else:
                            await self.client.delete_message(remote_target[0], remote_target[1])
                    async with write_session_scope() as session:
                        await session.execute(
                            update(TelegramObject)
                            .where(
                                TelegramObject.id == obj_id,
                                TelegramObject.state != "deleted",
                            )
                            .values(state="deleted", updated_at=datetime.now(UTC))
                        )
