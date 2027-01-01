"""structlog-based JSON logging with correlation/session id context."""
from __future__ import annotations

import contextvars
import logging
import os
import re

import structlog

try:
    from pydantic_core import to_json as _fast_to_json
except ImportError:  # pragma: no cover - optional fast JSON path
    _fast_to_json = None

from packages.core.log_hub import log_hub

_correlation_id: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "correlation_id", default=None
)
_session_id: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "session_id", default=None
)

_configured = False

_VALID_LEVELS = ("CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG")


def _resolve_level() -> int:
    """Muc log lay tu bien moi truong LOG_LEVEL (mac dinh INFO).

    Doc thang tu os.environ chu KHONG qua get_settings(): configure_logging()
    duoc goi o thoi diem import module (apps/api/main.py) va mot ValueError tu
    validator cua Settings o day se lam hong toan bo traceback khoi dong.
    """
    raw = (os.environ.get("LOG_LEVEL") or "INFO").strip().upper()
    if raw not in _VALID_LEVELS:
        raw = "INFO"
    return getattr(logging, raw)



_SENSITIVE_KEY_NAMES = frozenset(
    {
        "api_key",
        "apikey",
        "secret",
        "token",
        "password",
        "passwd",
        "authorization",
        "cookie",
        "secret_key",
        "telegram_bot_token",
        "bot_token",
        "access_token",
        "refresh_token",
        "id_token",
        "worker_token",
        "node_token",
        "webhook_secret",
        "s3_secret_key",
        "s3_access_key",
        "tiktok_cookie_session",
        "userbot_session",
        "telegram_userbot_session",
        "private_key",
    }
)
_SENSITIVE_SUBSTRINGS = (
    "secret",
    "password",
    "passwd",
    "api_key",
    "apikey",
    "cookie",
    "authorization",
    "private_key",
    "access_key",
    "session_str",
    "bot_token",
    "access_token",
    "refresh_token",
    "id_token",
    "worker_token",
    "node_token",
)
_SAFE_TOKEN_PREFIXES = ("has_", "total_", "count_", "num_", "is_")
_BOT_TOKEN_RE = re.compile(r"bot\d+:[A-Za-z0-9_-]+")
_BARE_BOT_TOKEN_RE = re.compile(r"\b\d{6,12}:[A-Za-z0-9_-]{24,}\b")
_API_KEY_RE = re.compile(r"sk_[A-Za-z0-9_-]{20,}")
_BEARER_RE = re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{16,}")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_URL_CRED_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]{0,31}://)([^/:@\s]*+):([^/@\s]++)@")
# Webhook URLs whose path itself is the credential (Discord/Slack).
_WEBHOOK_PATH_RE = re.compile(
    r"(?i)((?:canary\.|ptb\.)?discord(?:app)?\.com/api/webhooks/)[^\s/?#]+/[^\s/?#]+"
    r"|(hooks\.(?:gov-)?slack\.com/services/)[^\s?#]+"
)


def _is_sensitive_key(key: str) -> bool:
    low = key.lower()
    if low in _SENSITIVE_KEY_NAMES:
        return True
    if any(low.startswith(prefix) for prefix in _SAFE_TOKEN_PREFIXES):
        return False
    if low.endswith("_token"):
        return True
    return any(sub in low for sub in _SENSITIVE_SUBSTRINGS)


def _mask_string(val: str) -> str:
    # Fast path: skip all 6 regex passes on clean strings (UUIDs, usernames, statuses, numbers)
    # that cannot match bot tokens (:), URL creds (://), API keys (sk_), JWTs (eyJ), or Bearer.
    if (
        ":" not in val
        and "sk_" not in val
        and "eyJ" not in val
        and "bearer" not in val.lower()
    ):
        return val
    masked = _BOT_TOKEN_RE.sub("bot[REDACTED]", val)
    masked = _BARE_BOT_TOKEN_RE.sub("[REDACTED_TOKEN]", masked)
    masked = _API_KEY_RE.sub("sk_[REDACTED]", masked)
    masked = _JWT_RE.sub("eyJ[REDACTED]", masked)
    masked = _URL_CRED_RE.sub(r"\1\2:****@", masked)
    masked = _WEBHOOK_PATH_RE.sub(
        lambda m: (m.group(1) or m.group(2)) + "[REDACTED]", masked
    )
    return _BEARER_RE.sub(r"\1[REDACTED]", masked)


def _mask_val(val: object) -> object:
    if isinstance(val, str):
        return _mask_string(val)
    if isinstance(val, dict):
        return {k: ("***" if _is_sensitive_key(str(k)) else _mask_val(v)) for k, v in val.items()}
    if isinstance(val, list):
        return [_mask_val(x) for x in val]
    return val


def _mask_secrets(logger, method_name, event_dict):  # noqa: ANN001
    for key, value in list(event_dict.items()):
        if _is_sensitive_key(str(key)):
            event_dict[key] = "***"
        else:
            event_dict[key] = _mask_val(value)
    return event_dict


def _inject_context(logger, method_name, event_dict):  # noqa: ANN001
    cid = _correlation_id.get()
    sid = _session_id.get()
    if cid:
        event_dict["correlation_id"] = cid
    if sid:
        event_dict["session_id"] = sid
    return event_dict


_MAX_FIELD_CHARS = 300
_MAX_FIELDS = 12
_MAX_COLLECTION_ITEMS = 20


def _safe_log_value(value: object, depth: int = 0) -> object:
    """Trim arbitrary log values before they reach an SSE consumer.

    Log events routinely carry ORM objects, exceptions and big payloads. The
    live log viewer only needs a readable preview, so cap strings and nested
    collections instead of trying to JSON-serialize everything.
    """
    if depth > 2:
        return "...[depth]"
    if value is None or isinstance(value, bool | int | float):
        return value
    if isinstance(value, str):
        text = value.replace("\n", " ")
        return text[:_MAX_FIELD_CHARS] + "…" if len(text) > _MAX_FIELD_CHARS else text
    if isinstance(value, dict):
        return {
            str(k)[:60]: _safe_log_value(v, depth + 1)
            for k, v in list(value.items())[:_MAX_COLLECTION_ITEMS]
        }
    if isinstance(value, (list, tuple, set)):
        return [_safe_log_value(v, depth + 1) for v in list(value)[:_MAX_COLLECTION_ITEMS]]
    text = str(value)
    return text[:_MAX_FIELD_CHARS] + "…" if len(text) > _MAX_FIELD_CHARS else text


def _capture_log(logger, method_name, event_dict):  # noqa: ANN001
    """Mirror the masked event into the in-memory hub used by the log stream.

    Runs *after* ``_mask_secrets`` so credentials are redacted before the data
    is exposed over SSE. Must never raise: a broken diagnostics sink must not
    take down request logging.
    """
    try:
        fields: dict[str, object] = {}
        for key, value in event_dict.items():
            if key in ("event", "level", "timestamp"):
                continue
            if len(fields) >= _MAX_FIELDS:
                fields["_truncated"] = True
                break
            fields[str(key)[:60]] = _safe_log_value(value)
        log_hub.publish(
            ts=str(event_dict.get("timestamp") or ""),
            level=str(event_dict.get("level") or method_name or "info").upper(),
            event=str(event_dict.get("event") or ""),
            fields=fields,
        )
    except Exception:  # noqa: BLE001
        pass
    return event_dict


def _json_dumps_fast(obj: object, **_kwargs: object) -> str:
    if _fast_to_json is not None:
        return _fast_to_json(obj, fallback=str).decode("utf-8")
    import json

    return json.dumps(obj, default=str)


def configure_logging() -> None:
    global _configured
    if _configured:
        return
    level = _resolve_level()
    logging.basicConfig(format="%(message)s", level=level)
    # httpx/httpcore log the *full* request URL at INFO level, which for the
    # Telegram Bot API embeds the bot token in every line
    # ("POST https://api.telegram.org/bot<TOKEN>/sendDocument").
    # Anyone with read access to `docker logs` would obtain full control of the
    # bot, so these loggers are muted to WARNING.
    for _noisy in ("httpx", "httpcore", "httpcore.http11", "httpcore.connection"):
        logging.getLogger(_noisy).setLevel(logging.WARNING)
    structlog.configure(
        processors=[
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso"),
            _inject_context,
            _mask_secrets,
            _capture_log,
            structlog.processors.JSONRenderer(serializer=_json_dumps_fast),
        ],
        wrapper_class=structlog.make_filtering_bound_logger(level),
        logger_factory=structlog.PrintLoggerFactory(),
        cache_logger_on_first_use=True,
    )
    _configured = True



def get_logger(name: str):
    if not _configured:
        configure_logging()
    return structlog.get_logger(name)


def bind_correlation(correlation_id: str) -> None:
    _correlation_id.set(correlation_id)


def bind_session(session_id: str) -> None:
    _session_id.set(session_id)


def clear_context() -> None:
    _correlation_id.set(None)
    _session_id.set(None)
