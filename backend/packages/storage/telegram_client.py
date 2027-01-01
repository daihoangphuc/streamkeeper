"""Telegram Bot API HTTP client wrapper."""
from __future__ import annotations

import asyncio
import importlib.util
import os
import random
import time
import zlib
from collections import OrderedDict
from collections.abc import AsyncIterator

import httpx

from packages.core.logging import _mask_string, get_logger
from packages.core.settings import Settings

log = get_logger(__name__)
_HTTP2_AVAILABLE = importlib.util.find_spec("h2") is not None

# Shared retry schedule for bot API calls (read-only in every caller).
_RETRY_BACKOFF = (1, 2, 5, 10, 30)

# Local Bot API transport faults (DNS EAI_AGAIN / connect refused) are LAN-local and
# transient. The WAN/429 ladder above (1+2+5+10 = 18s) turned a single Docker DNS
# blip into a ~20s cold-seek stall. Retry those in milliseconds instead.
_TRANSPORT_BACKOFF = (0.15, 0.35, 0.8, 1.5, 2.0)

# Global ceiling on concurrent getFile RPCs to the local Bot API server. Its HTTP
# worker pool is small; 4-bot fan-out x prefetch x retries used to saturate it,
# starving accept() and producing ConnectTimeout storms (multi-second seek TTFB).
# A modest global cap keeps a first-resolve getFile near one RTT instead.
_GETFILE_SEM: asyncio.Semaphore | None = None
_GETFILE_SEM_LOOP: object = None
# Ceiling for the remembered-owner getFile fast path. Applied AFTER the
# concurrency slot is acquired so queue time never eats the budget (finding 10).
_OWNER_GETFILE_CEILING_SECONDS = 4.0


def _getfile_semaphore() -> asyncio.Semaphore:
    global _GETFILE_SEM, _GETFILE_SEM_LOOP
    loop = asyncio.get_running_loop()
    if _GETFILE_SEM is None or _GETFILE_SEM_LOOP is not loop:
        try:
            cap = int(os.environ.get("TELEGRAM_GETFILE_CONCURRENCY", "6"))
        except ValueError:
            cap = 6
        _GETFILE_SEM = asyncio.Semaphore(max(1, cap))
        _GETFILE_SEM_LOOP = loop
    return _GETFILE_SEM


_RUNTIME_TUNED = False


def _tune_runtime_once() -> None:
    """Widen the blocking-IO pools so getaddrinfo never queues behind disk writes.

    A saturated default executor surfaces as EAI_AGAIN ("Temporary failure in name
    resolution") for the local Bot API hostname, which then triggers the retry ladder.
    """
    global _RUNTIME_TUNED
    if _RUNTIME_TUNED:
        return
    _RUNTIME_TUNED = True
    try:
        import concurrent.futures

        asyncio.get_running_loop().set_default_executor(
            concurrent.futures.ThreadPoolExecutor(max_workers=32, thread_name_prefix="sk-io")
        )
    except Exception:  # noqa: BLE001 - tuning must never break startup
        pass
    try:
        import anyio.to_thread

        anyio.to_thread.current_default_thread_limiter().total_tokens = 64
    except Exception:  # noqa: BLE001
        pass


def _retry_backoff_delay(attempt: int, backoff: tuple[int, ...] = _RETRY_BACKOFF) -> float:
    """Jitter fixed backoff so parallel failures do not retry in lockstep.

    A server-supplied ``retry_after`` (429) is deliberately NOT jittered: it is
    an explicit instruction from Telegram and must be honoured verbatim.
    """
    base = backoff[min(max(attempt, 1) - 1, len(backoff) - 1)]
    return base * random.uniform(0.8, 1.2)


class TelegramFileTooBigError(Exception):
    """Raised when Telegram Bot API getFile returns a 'file is too big' error."""


class TelegramTransportError(httpx.TransportError):
    """Sanitized DNS/connect failure after upload retries are exhausted.

    Keeps the httpx.TransportError type for generic network error handling while
    carrying a masked message that never exposes bot tokens from API URLs.
    """

    def __init__(self, message: str, *, attempts: int = 0) -> None:
        self.attempts = attempts
        super().__init__(message)


class TelegramAPIError(httpx.HTTPStatusError):
    """Sanitized Telegram Bot API HTTP error that never leaks raw bot tokens."""

    def __init__(
        self,
        response: httpx.Response,
        *,
        masked_url: str,
        description: str = "",
        method: str = "POST",
    ) -> None:
        self.status_code = int(getattr(response, "status_code", 0) or 0)
        self.description = _mask_string(description.strip())
        self.masked_url = _mask_string(masked_url)
        safe_url = self.masked_url or "https://api.telegram.org/bot[REDACTED]"
        safe_req = httpx.Request(method, safe_url)
        msg = f"Telegram API {self.status_code} for '{safe_url}'"
        if self.description:
            msg = f"{msg}: {self.description}"
        super().__init__(msg, request=safe_req, response=response)


_BOT_FAILOVER_400_HINTS = (
    "chat not found",
    "need administrator rights",
    "bot was kicked",
    "bot is not a member",
    "have no rights",
    "not enough rights",
    "forbidden",
    "user is deactivated",
    "bot was blocked",
    "chat_write_forbidden",
    "peer_id_invalid",
)


def _extract_telegram_description(response: httpx.Response) -> str:
    try:
        data = response.json()
        if isinstance(data, dict):
            return str(data.get("description") or "").strip()
    except Exception:  # noqa: BLE001
        pass
    return ""


def _is_bot_failover_error(status_code: int, description: str) -> bool:
    if status_code in (401, 403):
        return True
    if status_code == 400:
        low = description.lower()
        return any(hint in low for hint in _BOT_FAILOVER_400_HINTS)
    return False


class TelegramFloodWaitError(Exception):
    """Raised when sendDocument exhausts retries while Telegram keeps answering 429."""

    def __init__(self, message: str, retry_after: float) -> None:
        super().__init__(message)
        self.retry_after = retry_after


class TelegramCircuitOpenError(TelegramFloodWaitError):
    """Fail-fast while the Telegram circuit breaker is open.

    Subclasses TelegramFloodWaitError on purpose: finalize/stream-upload/node
    upload already treat flood-wait as "pause + durable retry after
    retry_after, refund the attempt" -- exactly the right reaction to a
    systemic Telegram outage too, and it releases the postprocess slot
    instead of holding it while poking a dead/limited API. No HTTP request
    was made for this call, so callers must not record a per-file failure.
    """

    def __init__(self, message: str, retry_after: float, *, reason: str = "") -> None:
        super().__init__(message, retry_after)
        self.reason = reason


class _CircuitState:
    """One breaker scope (bot token x operation class). Plain attributes:
    check-and-set happens synchronously before any await, so a single event
    loop cannot interleave two half-open probes."""

    __slots__ = (
        "consecutive_failures",
        "opened_until",
        "probe_in_flight",
        "cooldown",
        "reason",
    )

    def __init__(self, cooldown: float) -> None:
        self.consecutive_failures = 0
        self.opened_until = 0.0
        self.probe_in_flight = False
        self.cooldown = cooldown
        self.reason = ""


def _is_method_unsupported(desc: str, status_code: int | None = None) -> bool:
    desc_lower = desc.lower()
    if "method not found" in desc_lower or "method is not available" in desc_lower:
        return True
    return status_code == 404 and "message" not in desc_lower


_BENIGN_DELETE_400_HINTS = (
    "message to delete not found",
    "messages to delete not found",
    "message can't be deleted",
    "message not found",
    "chat not found",
    "message_id_invalid",
)

_ALREADY_GONE_DELETE_400_HINTS = (
    "message to delete not found",
    "messages to delete not found",
    "message not found",
)


def _is_benign_delete_400(desc: str) -> bool:
    low = (desc or "").lower()
    return any(hint in low for hint in _BENIGN_DELETE_400_HINTS)


def _is_already_gone_delete_400(desc: str) -> bool:
    low = (desc or "").lower()
    return any(hint in low for hint in _ALREADY_GONE_DELETE_400_HINTS)


class TelegramClient:
    def __init__(self, settings: Settings):
        self._token = settings.telegram_bot_token
        self._tokens: list[str] = getattr(settings, "bot_tokens_pool", None) or (
            [settings.telegram_bot_token] if getattr(settings, "telegram_bot_token", None) else []
        )
        self._token_index = 0
        self._archive_chats: list[str] = list(
            getattr(settings, "archive_chat_ids_pool", None)
            or ([settings.telegram_chat_id] if getattr(settings, "telegram_chat_id", None) else [])
        )
        self._chat_id = self._archive_chats[0] if self._archive_chats else settings.telegram_chat_id
        self._api_base = settings.telegram_api_base.rstrip("/")
        self._is_public_api = (
            not self._api_base or "api.telegram.org" in self._api_base.lower()
        )
        self._bot_api_data_dir = (
            getattr(settings, "telegram_bot_api_data_dir", "") or ""
        ).rstrip("/")
        self._min_upload_interval = settings.telegram_min_upload_interval
        self._min_api_interval = settings.telegram_min_api_interval
        self._max_retries = settings.telegram_max_retries
        self._request_timeout = settings.telegram_request_timeout

        use_http2 = (
            _HTTP2_AVAILABLE
            and bool(getattr(settings, "telegram_http2_enabled", False))
            and self._api_base.lower().startswith("https://")
        )
        # Pool sized to real concurrency (upload semaphore 4 + API calls),
        # not 32: idle TLS sockets/buffers are RAM+fd held in BOTH the api
        # and worker processes on a 1 GiB box. 12 still leaves burst room
        # for deletes/getFile alongside 4 uploads.
        limits = httpx.Limits(
            max_connections=12,
            max_keepalive_connections=8,
            keepalive_expiry=300.0,
        )
        timeout = httpx.Timeout(self._request_timeout, connect=15.0, pool=15.0)
        self._client = httpx.AsyncClient(timeout=timeout, limits=limits, http2=use_http2)
        self._default_client = self._client
        self._default_client_request = self._client.request
        self._default_client_stream = self._client.stream
        # Isolate interactive playback reads (getFile + segment stream) from heavy
        # multi-MB sendDocument uploads so live recording bursts never evict playback
        # keep-alive TLS connections or exhaust pool slots.
        download_limits = httpx.Limits(
            max_connections=8,
            max_keepalive_connections=4,
            keepalive_expiry=120.0,
        )
        self._download_client = httpx.AsyncClient(
            timeout=httpx.Timeout(min(float(self._request_timeout), 25.0), connect=5.0, pool=5.0),
            limits=download_limits,
            http2=use_http2,
        )
        self._get_file_timeout = httpx.Timeout(
            min(float(self._request_timeout), 12.0), connect=5.0, pool=5.0
        )
        self._download_timeout = httpx.Timeout(
            min(float(self._request_timeout), 25.0), connect=5.0, pool=5.0
        )

        self._rate_limiter = asyncio.Lock()
        self._last_upload_time = 0.0
        self._last_api_time = 0.0
        self._last_api_time_by_token: dict[str, float] = {}

        self._upload_concurrency = max(1, int(getattr(settings, "telegram_upload_concurrency", 1)))
        self._upload_slots = asyncio.Semaphore(self._upload_concurrency)
        self._adaptive = bool(getattr(settings, "telegram_adaptive_rate_limit", True))
        self._upload_interval = self._min_upload_interval
        self._ok_streak = 0

        self._delete_messages_supported = True
        self._delete_messages_warned = False

        # Circuit breaker (per bot token x operation class, so an upload
        # flood on one bot never blocks playback getFile or another bot).
        self._breaker_enabled = bool(
            getattr(settings, "telegram_circuit_breaker_enabled", True)
        )
        self._breaker_threshold = max(
            1, int(getattr(settings, "telegram_circuit_breaker_failure_threshold", 3) or 3)
        )
        self._breaker_cooldown = max(
            1.0,
            float(getattr(settings, "telegram_circuit_breaker_cooldown_seconds", 60.0) or 60.0),
        )
        self._breaker_max_cooldown = max(
            self._breaker_cooldown,
            float(
                getattr(settings, "telegram_circuit_breaker_max_cooldown_seconds", 900.0)
                or 900.0
            ),
        )
        self._breaker_flood_threshold = max(
            0.0,
            float(
                getattr(settings, "telegram_circuit_breaker_flood_threshold_seconds", 60.0)
                or 60.0
            ),
        )
        self._circuits: dict[str, _CircuitState] = {}

        # Remember per-session custom tokens and winning pool tokens per file_id /
        # file_path so getFile + download use the exact bot that uploaded the chunk.
        self._extra_tokens: list[str] = []
        self._file_id_tokens: OrderedDict[str, str] = OrderedDict()
        self._verified_file_id_tokens: OrderedDict[str, str] = OrderedDict()
        self._file_path_tokens: OrderedDict[str, str] = OrderedDict()
        self._file_id_sizes: OrderedDict[str, int] = OrderedDict()
        self._max_token_cache = 4096

    @staticmethod
    def _remember_lru(cache: OrderedDict[str, str], key: str, value: str, max_len: int) -> None:
        if not key or not value:
            return
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > max_len:
            cache.popitem(last=False)

    @staticmethod
    def _remember_int_lru(cache: OrderedDict[str, int], key: str, value: int, max_len: int) -> None:
        if not key or value <= 0:
            return
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > max_len:
            cache.popitem(last=False)

    def _bot_id_from_path(self, file_path: str | None) -> str | None:
        if not file_path:
            return None
        normalized = file_path.replace("\\", "/")
        data_dir = self._bot_api_data_dir.replace("\\", "/").rstrip("/")
        if normalized.startswith("/") and data_dir:
            prefix = data_dir + "/"
            if normalized.startswith(prefix):
                bot_dir = normalized[len(prefix):].split("/", 1)[0]
                if bot_dir.isdigit():
                    return bot_dir
        return None

    def _token_for_bot_id(self, bot_id: str | None) -> str | None:
        if not bot_id:
            return None
        for tok in (self._token, *self._tokens, *self._extra_tokens):
            clean = (tok or "").strip()
            if clean and clean.split(":", 1)[0] == bot_id:
                return clean
        return None

    def token_for_bot_id(self, bot_id: str | None) -> str | None:
        """Public lookup for a configured bot token matching a numeric `bot_id`."""
        return self._token_for_bot_id(bot_id)

    @staticmethod
    def _token_id_prefix(token: str | None) -> str:
        clean = (token or "").strip()
        if clean and ":" in clean:
            return clean.split(":", 1)[0]
        return "default"

    def candidate_delete_tokens(self, preferred_token: str | None = None) -> list[str]:
        ordered: list[str] = []
        for tok in (preferred_token, self._token, *self._tokens, *self._extra_tokens):
            clean = (tok or "").strip()
            if clean and clean not in ordered:
                ordered.append(clean)
        return ordered or ([self._token] if self._token else [""])

    def known_token_for_file(
        self, file_id: str | None = None, file_path: str | None = None
    ) -> str | None:
        if file_id:
            tok = self._verified_file_id_tokens.get(file_id)
            if tok:
                return tok
        bot_id = self._bot_id_from_path(file_path)
        if bot_id:
            return self._token_for_bot_id(bot_id)
        if len(self._tokens) <= 1 and file_path:
            return self._file_path_tokens.get(file_path)
        return None

    def known_file_size(self, file_id: str | None) -> int | None:
        if not file_id:
            return None
        return self._file_id_sizes.get(file_id)

    def seed_bot_id(self, file_id: str | None, bot_id: str | None) -> bool:
        """Seed the preferred owning bot for `file_id` from persisted DB/path metadata.

        Uses `_file_id_tokens` (not `_verified_file_id_tokens`) so `get_file_path`
        tries ONLY that single bot first (1 RPC, zero 400 fan-out), while still
        self-healing via parallel pool probe if that bot token was ever rotated.
        """
        if not file_id or not bot_id:
            return False
        if file_id in self._verified_file_id_tokens:
            return True
        tok = self._token_for_bot_id(str(bot_id).strip())
        if not tok:
            return False
        self._remember_lru(self._file_id_tokens, file_id, tok, self._max_token_cache)
        return True

    def bot_id_for_file(
        self, file_id: str | None = None, file_path: str | None = None
    ) -> str | None:
        tok = self.known_token_for_file(file_id=file_id, file_path=file_path)
        if tok and ":" in tok:
            prefix = tok.split(":", 1)[0].strip()
            if prefix.isdigit():
                return prefix
        return self._bot_id_from_path(file_path)

    def forget_file_path_token(
        self, file_path: str | None = None, file_id: str | None = None
    ) -> None:
        if file_id:
            self._file_id_tokens.pop(file_id, None)
            self._verified_file_id_tokens.pop(file_id, None)
            self._file_id_sizes.pop(file_id, None)
        if file_path:
            self._file_path_tokens.pop(file_path, None)
            self._file_path_tokens.pop(file_path.replace("\\", "/"), None)
            for variant in self._file_path_candidates(file_path):
                self._file_path_tokens.pop(variant, None)

    def note_candidate_token(
        self,
        token: str | None,
        *,
        file_id: str | None = None,
        file_path: str | None = None,
        verified: bool = False,
    ) -> None:
        clean = (token or "").strip()
        if not clean:
            return
        if clean != self._token and clean not in self._tokens:
            if clean in self._extra_tokens:
                self._extra_tokens.remove(clean)
            self._extra_tokens.insert(0, clean)
            if len(self._extra_tokens) > 32:
                self._extra_tokens.pop()
        if file_id:
            if verified or file_id not in self._verified_file_id_tokens:
                self._remember_lru(self._file_id_tokens, file_id, clean, self._max_token_cache)
            if verified:
                self._remember_lru(
                    self._verified_file_id_tokens, file_id, clean, self._max_token_cache
                )
        if file_path:
            if len(self._tokens) <= 1:
                for variant in self._file_path_candidates(file_path):
                    self._remember_lru(self._file_path_tokens, variant, clean, self._max_token_cache)
                self._remember_lru(self._file_path_tokens, file_path, clean, self._max_token_cache)
            elif self._bot_id_from_path(file_path):
                self._remember_lru(self._file_path_tokens, file_path, clean, self._max_token_cache)

    def _candidate_tokens_for_file_id(self, file_id: str) -> list[str]:
        ordered: list[str] = []
        remembered = self._file_id_tokens.get(file_id)
        for tok in (remembered, self._token, *self._tokens, *self._extra_tokens):
            clean = (tok or "").strip()
            if clean and clean not in ordered:
                ordered.append(clean)
        return ordered or ([self._token] if self._token else [""])

    def _file_path_candidates(self, file_path: str) -> list[str]:
        normalized = file_path.replace("\\", "/")
        candidates: list[str] = []
        data_dir = self._bot_api_data_dir.replace("\\", "/").rstrip("/")
        if normalized.startswith("/") and data_dir:
            prefix = data_dir + "/"
            if normalized.startswith(prefix):
                rest = normalized[len(prefix):].lstrip("/")
                parts = rest.split("/", 1)
                if len(parts) == 2 and parts[0]:
                    if parts[0].isdigit():
                        candidates.append(parts[1].lstrip("/"))
                        if not self._is_public_api:
                            candidates.append(rest)
                    else:
                        candidates.append(rest)
                        if not self._is_public_api:
                            candidates.append(parts[1].lstrip("/"))
                elif rest:
                    candidates.append(rest)
        if not candidates or not self._is_public_api:
            candidates.append(normalized.lstrip("/"))
        return list(dict.fromkeys(candidates))

    def _candidate_tokens_for_file_path(
        self,
        file_path: str,
        path_candidates: list[str],
        *,
        file_id: str | None = None,
    ) -> list[str]:
        normalized = file_path.replace("\\", "/")
        ordered: list[str] = []

        # 1. Exact owning bot resolved by globally-unique file_id ALWAYS wins.
        #    On Telegram Cloud API, different bots reuse identical relative paths
        #    like "documents/file_500.ts" for completely unrelated files.
        if file_id:
            by_file_id = self._file_id_tokens.get(file_id)
            if by_file_id:
                ordered.append(by_file_id)

        # 2. Explicit <data_dir>/<bot_id>/documents/... path prefix uniquely identifies
        #    the owning bot even across container restarts.
        bot_dir = self._bot_id_from_path(file_path)
        if bot_dir:
            matched = self._token_for_bot_id(bot_dir)
            if matched and matched not in ordered:
                ordered.append(matched)

        # 3. Bare file_path cache is only collision-free when there is 1 bot or when
        #    the path itself carries <bot_id>.
        if len(self._tokens) <= 1 or bot_dir:
            remembered = self._file_path_tokens.get(file_path) or self._file_path_tokens.get(normalized)
            if remembered and remembered not in ordered:
                ordered.append(remembered)
            for cand in path_candidates:
                tok = self._file_path_tokens.get(cand)
                if tok and tok not in ordered:
                    ordered.append(tok)

        all_known = [
            tok.strip()
            for tok in (self._token, *self._tokens, *self._extra_tokens)
            if tok and tok.strip()
        ]
        for tok in all_known:
            if tok not in ordered:
                ordered.append(tok)
        return ordered or ([self._token] if self._token else [""])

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

    # -- Circuit breaker -------------------------------------------------
    # Scope = "<op-class>:<bot-id-prefix>". Upload flood must not block
    # playback reads; one bot's flood must not block a healthy pool bot.
    def _circuit(self, scope: str) -> _CircuitState:
        state = self._circuits.get(scope)
        if state is None:
            if len(self._circuits) >= 64:  # tokens are few; bound anyway
                self._circuits.pop(next(iter(self._circuits)), None)
            state = _CircuitState(self._breaker_cooldown)
            self._circuits[scope] = state
        return state

    def _breaker_before(self, scope: str) -> bool:
        """Gate one HTTP attempt. Returns True if this attempt is the single
        half-open probe. Raises TelegramCircuitOpenError (no HTTP made) while
        open, or while another probe is already in flight."""
        if not self._breaker_enabled:
            return False
        state = self._circuit(scope)
        now = time.monotonic()
        if state.opened_until > now:
            remaining = state.opened_until - now
            raise TelegramCircuitOpenError(
                f"telegram circuit open ({state.reason or 'systemic failure'}); "
                f"retry after {remaining:.0f}s",
                retry_after=remaining,
                reason=state.reason,
            )
        if state.opened_until > 0.0:
            # Cooldown elapsed: half-open. Exactly one probe may pass.
            if state.probe_in_flight:
                raise TelegramCircuitOpenError(
                    "telegram circuit half-open; probe already in flight",
                    retry_after=1.0,
                    reason=state.reason,
                )
            state.probe_in_flight = True
            return True
        return False

    def _breaker_reachable(self, scope: str, probe: bool) -> None:
        """Telegram answered (success or a per-file 4xx): the service is up,
        so systemic-failure counting resets and a probe closes the circuit."""
        if not self._breaker_enabled:
            return
        state = self._circuit(scope)
        if probe or state.opened_until > 0.0:
            log.info("telegram.circuit_closed", scope=scope)
        state.consecutive_failures = 0
        state.opened_until = 0.0
        state.probe_in_flight = False
        state.cooldown = self._breaker_cooldown
        state.reason = ""

    def _breaker_systemic_failure(
        self,
        scope: str,
        probe: bool,
        *,
        reason: str,
        retry_after: float | None = None,
    ) -> bool:
        """Record a transport/5xx/long-flood failure. Returns True when the
        circuit is now open (caller must stop retrying this scope)."""
        if not self._breaker_enabled:
            return False
        state = self._circuit(scope)
        state.probe_in_flight = False
        state.consecutive_failures += 1
        long_flood = (
            retry_after is not None and retry_after > self._breaker_flood_threshold
        )
        if not (probe or long_flood or state.consecutive_failures >= self._breaker_threshold):
            return False
        if long_flood:
            # Honour Telegram's instruction for the whole queue of this bot.
            cooldown = min(max(float(retry_after), self._breaker_cooldown), 3600.0)
        elif probe:
            cooldown = min(state.cooldown * 2.0, self._breaker_max_cooldown)
        else:
            cooldown = state.cooldown
        state.cooldown = min(max(cooldown, self._breaker_cooldown), 3600.0)
        state.opened_until = time.monotonic() + cooldown
        state.reason = reason
        log.warning(
            "telegram.circuit_opened",
            scope=scope,
            reason=reason,
            cooldown_seconds=round(cooldown, 1),
            consecutive_failures=state.consecutive_failures,
        )
        return True

    def _redact_url(self, url: str) -> str:
        return _mask_string(url)

    @staticmethod
    def _raise_for_status(
        response: httpx.Response, masked_url: str, *, method: str = "POST"
    ) -> None:
        if int(getattr(response, "status_code", 200) or 200) >= 400:
            desc = _extract_telegram_description(response)
            raise TelegramAPIError(
                response,
                masked_url=masked_url,
                description=desc,
                method=method,
            )

    def _get_download_client(self) -> httpx.AsyncClient:
        """Return dedicated playback download pool unless a test swapped or mocked `self._client`."""
        if (
            self._client is self._default_client
            and self._client.request == self._default_client_request
            and self._client.stream == self._default_client_stream
        ):
            return self._download_client
        return self._client

    async def close(self):
        await self._client.aclose()
        if self._download_client is not self._client and not self._download_client.is_closed:
            await self._download_client.aclose()

    async def _wait_for_rate_limit(self, is_heavy: bool, *, token_key: str | None = None):
        async with self._rate_limiter:
            now = asyncio.get_event_loop().time()
            if is_heavy:
                interval = self._upload_interval
                last = self._last_upload_time
                ready_at = max(last + interval, now)
                self._last_upload_time = ready_at
            else:
                interval = self._min_api_interval
                if token_key:
                    last = self._last_api_time_by_token.get(token_key, 0.0)
                    ready_at = max(last + interval, now)
                    self._last_api_time_by_token[token_key] = ready_at
                    if len(self._last_api_time_by_token) > 256:
                        self._last_api_time_by_token.pop(next(iter(self._last_api_time_by_token)), None)
                else:
                    last = self._last_api_time
                    ready_at = max(last + interval, now)
                    self._last_api_time = ready_at
            wait = ready_at - now
        if wait > 0:
            await asyncio.sleep(wait)

    async def _request_with_retry(
        self,
        method: str,
        url_path: str,
        *,
        rate_limit_key: str | None = None,
        max_attempts: int | None = None,
        backoff: tuple[float, ...] = _RETRY_BACKOFF,
        max_retry_after: float = 60.0,
        http_client: httpx.AsyncClient | None = None,
        **kwargs,
    ) -> httpx.Response:
        url = f"{self._api_base}{url_path}"
        _tune_runtime_once()
        attempts = 0
        limit_attempts = max(1, int(max_attempts if max_attempts is not None else self._max_retries))
        is_heavy = any(x in url_path for x in ("sendDocument", "sendPhoto"))
        client = http_client if http_client is not None else self._client
        _tok = url_path.split("/bot", 1)[1].split("/", 1)[0] if "/bot" in url_path else ""
        scope = f"{'upload' if is_heavy else 'api'}:{self._token_id_prefix(_tok)}"

        while True:
            attempts += 1
            probe = self._breaker_before(scope)
            await self._wait_for_rate_limit(is_heavy, token_key=rate_limit_key)
            masked_url = self._redact_url(url)
            try:
                response = await client.request(method, url, **kwargs)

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
                    opened = self._breaker_systemic_failure(
                        scope, probe, reason="flood_429", retry_after=retry_after
                    )
                    if opened:
                        raise TelegramCircuitOpenError(
                            f"telegram flood-limited (retry_after={retry_after:.0f}s)",
                            retry_after=max(
                                retry_after,
                                self._circuit(scope).opened_until - time.monotonic(),
                            ),
                            reason="flood_429",
                        )
                    if retry_after > max_retry_after or attempts >= limit_attempts:
                        self._raise_for_status(response, masked_url, method=method)
                    await asyncio.sleep(min(retry_after, max_retry_after))
                    continue

                elif response.status_code == 413:
                    self._breaker_reachable(scope, probe)
                    log.error("telegram.payload_too_large", url=masked_url, status_code=413)
                    self._raise_for_status(response, masked_url, method=method)

                elif response.status_code >= 500:
                    log.warning(
                        "telegram.server_error",
                        url=masked_url,
                        status_code=response.status_code,
                        attempt=attempts,
                    )
                    opened = self._breaker_systemic_failure(
                        scope, probe, reason=f"http_{response.status_code}"
                    )
                    if opened:
                        raise TelegramCircuitOpenError(
                            f"telegram server error {response.status_code}; circuit open",
                            retry_after=max(
                                1.0,
                                self._circuit(scope).opened_until - time.monotonic(),
                            ),
                            reason=f"http_{response.status_code}",
                        )
                    if attempts < limit_attempts:
                        await asyncio.sleep(_retry_backoff_delay(attempts, backoff))
                        continue
                    self._raise_for_status(response, masked_url, method=method)

                else:
                    # Any non-429/5xx answer proves Telegram is reachable; a
                    # per-file 4xx must never trip the systemic breaker.
                    self._breaker_reachable(scope, probe)
                    if response.status_code == 400:
                        description = _extract_telegram_description(response)
                        if "too big" in description.lower():
                            raise TelegramFileTooBigError(f"Telegram file too big: {description}")

                    self._raise_for_status(response, masked_url, method=method)
                    return response

            except TelegramCircuitOpenError:
                raise
            except httpx.TransportError as e:
                log.warning(
                    "telegram.transport_error",
                    url=masked_url,
                    error=str(e),
                    attempt=attempts,
                )
                opened = self._breaker_systemic_failure(
                    scope, probe, reason="transport"
                )
                if opened:
                    raise TelegramCircuitOpenError(
                        "telegram transport failure; circuit open",
                        retry_after=max(
                            1.0, self._circuit(scope).opened_until - time.monotonic()
                        ),
                        reason="transport",
                    ) from e
                if attempts < limit_attempts:
                    await asyncio.sleep(_retry_backoff_delay(attempts, _TRANSPORT_BACKOFF))
                    continue
                raise

    def _candidate_upload_tokens(self, explicit_token: str | None) -> list[str]:
        if explicit_token:
            return [explicit_token]
        primary = self._next_token()
        ordered = [primary] if primary else []
        for tok in self._tokens:
            if tok and tok not in ordered:
                ordered.append(tok)
        return ordered or ([self._token] if self._token else [""])

    def _parse_send_document_response(
        self,
        response: httpx.Response,
        *,
        expected_size: int,
        filename: str,
        chosen_token: str,
        chosen_chat_id: str,
    ) -> dict:
        result = response.json()
        if not result.get("ok"):
            raise ValueError(f"Telegram upload failed: {result.get('description')}")

        doc = result["result"].get("document")
        if not doc:
            raise ValueError(
                "Telegram response has no 'document': the file was probably"
                " re-encoded as video/photo. Send .ts/.m3u8 as documents only."
            )

        actual = int(doc.get("file_size") or 0)
        if actual != expected_size:
            raise ValueError(
                f"Telegram stored {actual} bytes but the local file is"
                f" {expected_size} bytes ({filename}); treating as a failed upload"
            )

        bot_id = None
        if chosen_token and ":" in chosen_token:
            candidate_id = chosen_token.split(":", 1)[0].strip()
            if candidate_id.isdigit():
                bot_id = candidate_id
        self.note_candidate_token(chosen_token, file_id=doc["file_id"], verified=True)
        if actual > 0:
            self._remember_int_lru(self._file_id_sizes, doc["file_id"], actual, self._max_token_cache)
        self._note_upload_ok()
        return {
            "file_id": doc["file_id"],
            "message_id": result["result"]["message_id"],
            "chat_id": str(chosen_chat_id),
            "bot_id": bot_id,
            "file_size": actual,
        }

    def _classify_send_document_4xx(
        self,
        response: httpx.Response,
        *,
        masked_url: str,
        chosen_chat_id: str,
        can_failover: bool,
        bot_attempt: int,
        total_bots: int,
    ) -> TelegramAPIError:
        desc = _extract_telegram_description(response)
        if response.status_code == 400 and "too big" in desc.lower():
            raise TelegramFileTooBigError(f"Telegram file too big: {desc}")
        api_err = TelegramAPIError(
            response,
            masked_url=masked_url,
            description=desc,
            method="POST",
        )
        if can_failover and _is_bot_failover_error(response.status_code, desc):
            log.warning(
                "telegram.send_document_bot_failover",
                url=masked_url,
                chat_id=str(chosen_chat_id),
                status_code=response.status_code,
                description=api_err.description,
                bot_attempt=bot_attempt,
                total_bots=total_bots,
            )
            return api_err
        log.error(
            "telegram.send_document_rejected",
            url=masked_url,
            chat_id=str(chosen_chat_id),
            status_code=response.status_code,
            description=api_err.description,
        )
        raise api_err

    async def _send_document_with_token(
        self,
        chosen_token: str,
        *,
        file_path: str,
        expected_size: int,
        filename: str,
        content_type: str,
        chosen_chat_id: str,
        can_failover: bool,
        bot_attempt: int,
        total_bots: int,
    ) -> tuple[dict | None, Exception | None, float | None, bool]:
        url = f"{self._api_base}/bot{chosen_token}/sendDocument"
        masked_url = self._redact_url(url)
        last_exc: Exception | None = None
        last_retry_after: float | None = None
        scope = f"upload:{self._token_id_prefix(chosen_token)}"

        for attempt in range(1, self._max_retries + 1):
            try:
                probe = self._breaker_before(scope)
            except TelegramCircuitOpenError as exc:
                # No HTTP made. Another pool bot may still be healthy.
                return None, exc, exc.retry_after, can_failover
            await self._wait_for_rate_limit(is_heavy=True)
            # Stream directly from an open binary file handle (httpx FileField reads
            # in 64 KiB chunks) instead of loading up to 4 x 18 MB into Python RAM.
            fh = await asyncio.to_thread(open, file_path, "rb")
            try:
                response = await self._client.post(
                    url,
                    files={"document": (filename, fh, content_type)},
                    data={
                        "chat_id": chosen_chat_id,
                        "disable_notification": "true",
                        "disable_content_type_detection": "true",
                    },
                )
            except httpx.TransportError as exc:
                log.warning(
                    "telegram.transport_error",
                    url=masked_url,
                    error=_mask_string(str(exc)),
                    attempt=attempt,
                )
                last_exc = exc
                if self._breaker_systemic_failure(scope, probe, reason="transport"):
                    circuit_exc = TelegramCircuitOpenError(
                        "telegram transport failure; circuit open",
                        retry_after=max(
                            1.0, self._circuit(scope).opened_until - time.monotonic()
                        ),
                        reason="transport",
                    )
                    return None, circuit_exc, circuit_exc.retry_after, can_failover
                if attempt < self._max_retries:
                    await asyncio.sleep(_retry_backoff_delay(attempt, _TRANSPORT_BACKOFF))
                continue
            finally:
                await asyncio.to_thread(fh.close)

            if response.status_code == 429:
                retry_after = 1.0
                try:
                    retry_after = float(
                        response.json().get("parameters", {}).get("retry_after", 1.0)
                    )
                except Exception:  # noqa: BLE001
                    pass
                last_retry_after = retry_after
                log.warning(
                    "telegram.rate_limit",
                    url=masked_url,
                    retry_after=retry_after,
                    attempt=attempt,
                )
                self._note_rate_limited(retry_after)
                opened = self._breaker_systemic_failure(
                    scope, probe, reason="flood_429", retry_after=retry_after
                )
                if opened or retry_after > 60.0:
                    flood_exc = TelegramCircuitOpenError(
                        f"sendDocument flood-limited (retry_after={retry_after:.0f}s)",
                        retry_after=retry_after,
                        reason="flood_429",
                    )
                    return None, flood_exc, retry_after, can_failover
                if attempt < self._max_retries:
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
                last_exc = RuntimeError(f"telegram {response.status_code}")
                if self._breaker_systemic_failure(
                    scope, probe, reason=f"http_{response.status_code}"
                ):
                    circuit_exc = TelegramCircuitOpenError(
                        f"telegram server error {response.status_code}; circuit open",
                        retry_after=max(
                            1.0, self._circuit(scope).opened_until - time.monotonic()
                        ),
                        reason=f"http_{response.status_code}",
                    )
                    return None, circuit_exc, circuit_exc.retry_after, can_failover
                if attempt < self._max_retries:
                    await asyncio.sleep(_retry_backoff_delay(attempt, _RETRY_BACKOFF))
                continue

            if response.status_code >= 400:
                self._breaker_reachable(scope, probe)
                failover_err = self._classify_send_document_4xx(
                    response,
                    masked_url=masked_url,
                    chosen_chat_id=chosen_chat_id,
                    can_failover=can_failover,
                    bot_attempt=bot_attempt,
                    total_bots=total_bots,
                )
                return None, failover_err, last_retry_after, True

            self._breaker_reachable(scope, probe)
            parsed = self._parse_send_document_response(
                response,
                expected_size=expected_size,
                filename=filename,
                chosen_token=chosen_token,
                chosen_chat_id=chosen_chat_id,
            )
            return parsed, None, None, False

        return None, last_exc, last_retry_after, False

    async def send_document(
        self,
        file_path: str,
        filename: str,
        content_type: str = "video/mp2t",
        chat_id: str | None = None,
        bot_token: str | None = None,
    ) -> dict:
        """Upload one file as a Telegram document, failing over across bot pool on auth/chat errors."""
        candidate_tokens = self._candidate_upload_tokens(bot_token)
        chosen_chat_id = chat_id or self._chat_id

        last_exc: Exception | None = None
        last_retry_after: float | None = None
        async with self._upload_slots:
            expected_size = await asyncio.to_thread(os.path.getsize, file_path)
            for token_idx, chosen_token in enumerate(candidate_tokens):
                res, err, retry_after, should_failover = await self._send_document_with_token(
                    chosen_token,
                    file_path=file_path,
                    expected_size=expected_size,
                    filename=filename,
                    content_type=content_type,
                    chosen_chat_id=chosen_chat_id,
                    can_failover=(token_idx + 1 < len(candidate_tokens)),
                    bot_attempt=token_idx + 1,
                    total_bots=len(candidate_tokens),
                )
                if res is not None:
                    return res
                last_exc = err or last_exc
                if retry_after is not None:
                    last_retry_after = retry_after
                if not should_failover:
                    break

        if isinstance(last_exc, TelegramCircuitOpenError):
            raise last_exc
        if last_retry_after is not None:
            raise TelegramFloodWaitError(
                f"sendDocument flood-limited (retry_after={last_retry_after:.0f}s)",
                retry_after=last_retry_after,
            )
        if isinstance(last_exc, httpx.TransportError):
            attempts = max(1, int(self._max_retries))
            reason = _mask_string(str(last_exc).strip() or type(last_exc).__name__)
            raise TelegramTransportError(
                f"Telegram sendDocument transport error after {attempts} attempt(s): {reason}",
                attempts=attempts,
            ) from last_exc
        raise last_exc or RuntimeError(f"sendDocument exhausted retries for {filename}")

    def _remember_resolved_file_path(
        self, file_id: str, token: str, file_path: str, *, file_size: int | None = None
    ) -> None:
        self._remember_lru(self._file_id_tokens, file_id, token, self._max_token_cache)
        self._remember_lru(self._verified_file_id_tokens, file_id, token, self._max_token_cache)
        if file_size is not None and file_size > 0:
            self._remember_int_lru(self._file_id_sizes, file_id, file_size, self._max_token_cache)
        # Never index bare "documents/file_N.ts" globally across a multi-bot pool:
        # every Telegram bot has its own independent file_N counter, so Bot 1's
        # documents/file_500.ts would hijack Bot 3's documents/file_500.ts.
        if len(self._tokens) <= 1:
            for variant in self._file_path_candidates(file_path):
                self._remember_lru(self._file_path_tokens, variant, token, self._max_token_cache)
            self._remember_lru(self._file_path_tokens, file_path, token, self._max_token_cache)
        elif self._bot_id_from_path(file_path):
            self._remember_lru(self._file_path_tokens, file_path, token, self._max_token_cache)

    async def _get_file_path_one(
        self, token: str, file_id: str, *, resolve_timeout: float | None = None
    ) -> tuple[str, str, int | None]:
        # Interactive playback path: keep retry budget tight (<1.5s) so a transient
        # 5xx/429 on one bot never freezes the player past hls.js's 15s TTFB budget.
        # Global getFile concurrency cap: never let fan-out/prefetch/retries saturate
        # the Bot API worker pool (root cause of ConnectTimeout seek stalls).
        async with _getfile_semaphore():
            # The resolve ceiling starts here - AFTER the concurrency slot is
            # acquired - so semaphore queue time never consumes it (finding 10).
            response = await asyncio.wait_for(
                self._request_with_retry(
                    "POST",
                    f"/bot{token}/getFile",
                    rate_limit_key=token,
                    max_attempts=2,
                    backoff=(0.25, 0.75),
                    max_retry_after=3.0,
                    http_client=self._get_download_client(),
                    json={"file_id": file_id},
                    timeout=self._get_file_timeout,
                ),
                timeout=resolve_timeout,
            )
            result = response.json()
            if not result.get("ok"):
                raise ValueError(f"Telegram getFile failed: {result.get('description')}")
            file_obj = result["result"]
            raw_size = file_obj.get("file_size")
            file_size = int(raw_size) if isinstance(raw_size, int) and raw_size > 0 else None
            return token, file_obj["file_path"], file_size

    async def _probe_get_file_parallel(
        self, tokens: list[str], file_id: str, *, base_index: int = 0
    ) -> str:
        tasks = {
            asyncio.create_task(self._get_file_path_one(tok, file_id)): (base_index + i, tok)
            for i, tok in enumerate(tokens)
        }
        pending = set(tasks.keys())
        last_exc: Exception | None = None
        try:
            while pending:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    pool_idx, _tok = tasks[task]
                    try:
                        winning_token, file_path, file_size = task.result()
                    except TelegramFileTooBigError:
                        raise
                    except httpx.HTTPStatusError as exc:
                        last_exc = exc
                        if exc.response.status_code in (400, 401, 403, 404):
                            log.debug(
                                "telegram.get_file_token_miss",
                                pool_index=pool_idx,
                                status_code=exc.response.status_code,
                            )
                            continue
                        raise
                    except ValueError as exc:
                        last_exc = exc
                        log.debug("telegram.get_file_token_miss", pool_index=pool_idx, error=str(exc))
                        continue
                    except (httpx.TransportError, TimeoutError) as exc:
                        last_exc = exc
                        log.debug(
                            "telegram.get_file_token_transport_miss",
                            pool_index=pool_idx,
                            error_type=type(exc).__name__,
                        )
                        continue
                    self._remember_resolved_file_path(
                        file_id, winning_token, file_path, file_size=file_size
                    )
                    if pool_idx > 0:
                        log.info("telegram.get_file_pool_resolved", pool_index=pool_idx)
                    return file_path
        finally:
            for remaining in pending:
                remaining.cancel()
            # F21: asyncio.wait can hand back several DONE tasks at once; returning on
            # the winner (or raising on 5xx/too-big) left the other done losers'
            # exceptions unretrieved -> "Task exception was never retrieved" storms.
            # Gather EVERY task (winner included - idempotent) so all outcomes are
            # retrieved and cancelled stragglers are awaited.
            await asyncio.gather(*tasks, return_exceptions=True)
        assert last_exc is not None
        raise last_exc

    async def get_file_path(self, file_id: str) -> str:
        candidates = self._candidate_tokens_for_file_id(file_id)
        if len(candidates) == 1:
            token, file_path, file_size = await self._get_file_path_one(candidates[0], file_id)
            self._remember_resolved_file_path(file_id, token, file_path, file_size=file_size)
            return file_path

        # Fast path: try the remembered owning bot first with a short 4s ceiling;
        # on auth/miss, 429, 5xx, or timeout, fail over immediately to remaining bots.
        remembered = self._file_id_tokens.get(file_id)
        if remembered and candidates and candidates[0] == remembered:
            try:
                token, file_path, file_size = await self._get_file_path_one(
                    candidates[0], file_id, resolve_timeout=_OWNER_GETFILE_CEILING_SECONDS
                )
                self._remember_resolved_file_path(file_id, token, file_path, file_size=file_size)
                return file_path
            except TelegramFileTooBigError:
                raise
            except (httpx.HTTPStatusError, ValueError, httpx.TransportError, TimeoutError) as exc:
                log.debug("telegram.get_file_token_miss", pool_index=0, error_type=type(exc).__name__)
                deterministic_miss = isinstance(exc, ValueError) or (
                    isinstance(exc, httpx.HTTPStatusError)
                    and exc.response.status_code in (400, 401, 403, 404)
                )
                if deterministic_miss:
                    return await self._probe_get_file_parallel(
                        candidates[1:], file_id, base_index=1
                    )
                # Transient owner failure (timeout/transport/5xx/429): keep the
                # owner in the probe - it is still the most likely bot (finding 10).
                return await self._probe_get_file_parallel(candidates, file_id, base_index=0)

        # Unknown owning bot across a multi-bot pool: probe all candidate bots
        # concurrently so resolution finishes in 1 RTT instead of N sequential RTTs.
        return await self._probe_get_file_parallel(candidates, file_id, base_index=0)

    async def stream_file(
        self,
        file_path: str,
        chunk_size: int = 262144,
        *,
        file_id: str | None = None,
        expected_size: int | None = None,
    ) -> AsyncIterator[bytes]:
        if os.path.isabs(file_path) and await asyncio.to_thread(os.path.exists, file_path):
            f = await asyncio.to_thread(open, file_path, "rb")
            try:
                while True:
                    chunk = await asyncio.to_thread(f.read, 262144)
                    if not chunk:
                        break
                    yield chunk
            finally:
                await asyncio.to_thread(f.close)
            return

        path_candidates = self._file_path_candidates(file_path)
        verified_token = self._verified_file_id_tokens.get(file_id) if file_id else None
        if not verified_token:
            bot_dir = self._bot_id_from_path(file_path)
            if bot_dir:
                verified_token = self._token_for_bot_id(bot_dir)

        if verified_token and self._is_public_api:
            # On public Cloud Bot API, relative file_paths are bot-private; once
            # we know the exact owning bot (via getFile or <bot_id>/ prefix),
            # never fall back to another bot's unrelated documents/file_N.ts.
            token_candidates = [verified_token]
        else:
            token_candidates = self._candidate_tokens_for_file_path(
                file_path, path_candidates, file_id=file_id
            )
        attempts = [(tok, clean_path) for tok in token_candidates for clean_path in path_candidates]

        last_exc: Exception | None = None
        dl_client = self._get_download_client()
        for idx, (tok, clean_path) in enumerate(attempts):
            url = f"{self._api_base}/file/bot{tok}/{clean_path}"
            masked_url = self._redact_url(url)
            try:
                async with dl_client.stream("GET", url, timeout=self._download_timeout) as r:
                    if int(getattr(r, "status_code", 200) or 200) >= 400:
                        desc = ""
                        try:
                            await r.aread()
                            desc = _extract_telegram_description(r)
                        except Exception:  # noqa: BLE001
                            pass
                        raise TelegramAPIError(r, masked_url=masked_url, description=desc, method="GET")
                    # Reject cross-bot filename collisions (two bots both having
                    # "documents/file_N.ts" with different sizes) before transferring
                    # the wrong file's body bytes.
                    raw_cl = r.headers.get("content-length") if hasattr(r, "headers") else None
                    cl_int = int(raw_cl) if raw_cl and raw_cl.isdigit() else None
                    if expected_size and expected_size > 0 and idx + 1 < len(attempts):
                        if cl_int is not None and cl_int != expected_size:
                            log.debug(
                                "telegram.download_size_mismatch_skip",
                                url=masked_url,
                                actual_length=cl_int,
                                expected_size=expected_size,
                            )
                            continue
                    if file_id:
                        self._remember_lru(self._file_id_tokens, file_id, tok, self._max_token_cache)
                        if cl_int is not None and cl_int > 0:
                            self._remember_int_lru(
                                self._file_id_sizes, file_id, cl_int, self._max_token_cache
                            )
                        if (
                            verified_token == tok
                            or len(self._tokens) <= 1
                            or (expected_size and expected_size > 0 and cl_int == expected_size)
                        ):
                            self._remember_lru(
                                self._verified_file_id_tokens, file_id, tok, self._max_token_cache
                            )
                    if len(self._tokens) <= 1:
                        self._remember_lru(self._file_path_tokens, file_path, tok, self._max_token_cache)
                        self._remember_lru(self._file_path_tokens, clean_path, tok, self._max_token_cache)
                    elif self._bot_id_from_path(file_path):
                        self._remember_lru(self._file_path_tokens, file_path, tok, self._max_token_cache)
                    async for chunk in r.aiter_bytes(chunk_size):
                        yield chunk
                return
            except httpx.HTTPStatusError as e:
                last_exc = e
                if e.response.status_code in (400, 401, 404) and idx + 1 < len(attempts):
                    log.debug("telegram.download_path_miss", url=masked_url, status_code=e.response.status_code)
                    continue
                log.error("telegram.download_failed", url=masked_url, status_code=e.response.status_code)
                raise
            except httpx.TransportError as e:
                last_exc = e
                log.error("telegram.download_transport_error", url=masked_url, error=str(e))
                raise
        if last_exc is not None:
            raise last_exc

    async def delete_message(
        self,
        chat_id: int | str,
        message_id: int,
        *,
        bot_token: str | None = None,
    ) -> bool:
        token = bot_token or self._token
        rate_key = f"del:{self._token_id_prefix(token)}:{chat_id}"
        try:
            response = await self._request_with_retry(
                "POST",
                f"/bot{token}/deleteMessage",
                rate_limit_key=rate_key,
                json={"chat_id": chat_id, "message_id": message_id},
            )
            result = response.json()
            return bool(result.get("ok"))
        except httpx.HTTPStatusError as e:
            desc = _extract_telegram_description(e.response)
            if _is_benign_delete_400(desc) or e.response.status_code == 400:
                return True
            log.warning(
                "telegram.delete_message_failed",
                chat_id=chat_id,
                message_id=message_id,
                error=str(e),
            )
            return False
        except Exception as e:
            log.warning(
                "telegram.delete_message_failed",
                chat_id=chat_id,
                message_id=message_id,
                error=str(e),
            )
            return False

    async def _delete_messages_single_fallback(
        self,
        chat_id: int | str,
        message_ids: list[int],
        *,
        bot_token: str | None = None,
        fallback_error: str = "deleteMessages not supported",
    ) -> dict[int, tuple[bool, str | None]]:
        """Bounded concurrent single-message fallback ONLY when deleteMessages is unsupported."""
        results: dict[int, tuple[bool, str | None]] = {}
        sem = asyncio.Semaphore(4)

        async def _one(msg_id: int) -> None:
            async with sem:
                ok = await self.delete_message(chat_id, msg_id, bot_token=bot_token)
                results[msg_id] = (ok, None if ok else fallback_error)

        await asyncio.gather(*(_one(mid) for mid in message_ids))
        return results

    async def _call_delete_messages_once(
        self,
        chat_id: int | str,
        chunk: list[int],
        token: str,
    ) -> tuple[bool, int | None, str, bool]:
        """Execute 1 `deleteMessages` RPC.

        Returns `(ok, status_code, description, is_transient_error)`.
        """
        rate_key = f"del:{self._token_id_prefix(token)}:{chat_id}"
        try:
            response = await self._request_with_retry(
                "POST",
                f"/bot{token}/deleteMessages",
                rate_limit_key=rate_key,
                json={"chat_id": chat_id, "message_ids": chunk},
            )
            res_json = response.json()
            if res_json.get("ok"):
                return True, int(getattr(response, "status_code", 200) or 200), "", False
            desc = str(res_json.get("description") or "Unknown error")
            status_code = int(getattr(response, "status_code", 400) or 400)
            is_transient = status_code == 429 or status_code >= 500
            return False, status_code, desc, is_transient
        except httpx.HTTPStatusError as e:
            status_code = int(getattr(e.response, "status_code", 0) or 0)
            desc = _extract_telegram_description(e.response) or str(e)
            is_transient = status_code == 429 or status_code >= 500
            return False, status_code, desc, is_transient
        except httpx.TransportError as e:
            return False, None, str(e), True
        except Exception as e:
            return False, None, str(e), True

    async def _delete_messages_chunk(
        self,
        chat_id: int | str,
        chunk: list[int],
        tokens: list[str],
        *,
        depth: int = 0,
    ) -> dict[int, tuple[bool, str | None]]:
        if not chunk:
            return {}

        primary_tok = tokens[0]
        ok, status_code, desc, is_transient = await self._call_delete_messages_once(
            chat_id, chunk, primary_tok
        )
        if ok:
            return {msg_id: (True, None) for msg_id in chunk}

        if _is_method_unsupported(desc, status_code):
            if not self._delete_messages_warned:
                log.warning("telegram.delete_messages_not_supported", error=desc)
                self._delete_messages_warned = True
            self._delete_messages_supported = False
            return await self._delete_messages_single_fallback(
                chat_id, chunk, bot_token=primary_tok, fallback_error=desc
            )

        # Transient 429 / 5xx / transport error: NEVER amplify into 100x single deletes!
        if is_transient:
            return {msg_id: (False, desc) for msg_id in chunk}

        # Messages already missing in this chat: resolve entire batch in 1 RPC.
        if status_code == 400 and _is_already_gone_delete_400(desc):
            return {msg_id: (True, None) for msg_id in chunk}

        # Multi-bot failover: if another bot in the pool owns/admins this chat,
        # try 1 batch deleteMessages RPC per alternate bot (never 100x single calls).
        last_status = status_code
        last_desc = desc
        is_group_or_channel = str(chat_id).strip().startswith("-")
        should_failover = len(tokens) > 1 and (
            _is_bot_failover_error(status_code or 400, desc)
            or (status_code == 400 and is_group_or_channel and "can't be deleted" in desc.lower())
        )
        if should_failover:
            for alt_tok in tokens[1:]:
                alt_ok, alt_status, alt_desc, alt_transient = await self._call_delete_messages_once(
                    chat_id, chunk, alt_tok
                )
                if alt_ok:
                    return {msg_id: (True, None) for msg_id in chunk}
                if _is_method_unsupported(alt_desc, alt_status):
                    if not self._delete_messages_warned:
                        log.warning("telegram.delete_messages_not_supported", error=alt_desc)
                        self._delete_messages_warned = True
                    self._delete_messages_supported = False
                    return await self._delete_messages_single_fallback(
                        chat_id, chunk, bot_token=alt_tok, fallback_error=alt_desc
                    )
                if alt_transient:
                    return {msg_id: (False, alt_desc) for msg_id in chunk}
                if alt_status == 400 and _is_already_gone_delete_400(alt_desc):
                    return {msg_id: (True, None) for msg_id in chunk}
                last_status = alt_status
                last_desc = alt_desc

        # Benign 400 after checking owning/alternate bots (e.g. private DM >48h
        # "message can't be deleted" or deleted chat "chat not found"): complete in 1 RPC.
        if last_status == 400 and _is_benign_delete_400(last_desc):
            return {msg_id: (True, None) for msg_id in chunk}

        # Unexpected non-benign 400 on a multi-message chunk: binary split in O(log N)
        # to isolate any single bad message ID without falling back to N serial calls.
        if last_status == 400 and len(chunk) > 1 and depth < 7:
            mid = len(chunk) // 2
            left_res = await self._delete_messages_chunk(
                chat_id, chunk[:mid], tokens, depth=depth + 1
            )
            right_res = await self._delete_messages_chunk(
                chat_id, chunk[mid:], tokens, depth=depth + 1
            )
            left_res.update(right_res)
            return left_res

        return {msg_id: (False, last_desc) for msg_id in chunk}

    async def delete_messages(
        self,
        chat_id: int | str,
        message_ids: list[int],
        *,
        bot_token: str | None = None,
    ) -> dict[int, tuple[bool, str | None]]:
        results: dict[int, tuple[bool, str | None]] = {}
        if not message_ids:
            return results

        tokens = self.candidate_delete_tokens(bot_token)
        if not self._delete_messages_supported:
            return await self._delete_messages_single_fallback(
                chat_id, message_ids, bot_token=tokens[0]
            )

        chunks = [message_ids[i:i + 100] for i in range(0, len(message_ids), 100)]
        for chunk in chunks:
            if not self._delete_messages_supported:
                results.update(
                    await self._delete_messages_single_fallback(
                        chat_id, chunk, bot_token=tokens[0]
                    )
                )
                continue
            chunk_results = await self._delete_messages_chunk(chat_id, chunk, tokens)
            results.update(chunk_results)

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
