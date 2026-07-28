"""structlog-based JSON logging with correlation/session id context."""
from __future__ import annotations

import contextvars
import logging
import os

import structlog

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


def _inject_context(logger, method_name, event_dict):  # noqa: ANN001
    cid = _correlation_id.get()
    sid = _session_id.get()
    if cid:
        event_dict["correlation_id"] = cid
    if sid:
        event_dict["session_id"] = sid
    return event_dict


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
            structlog.processors.JSONRenderer(),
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
