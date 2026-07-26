"""structlog-based JSON logging with correlation/session id context."""
from __future__ import annotations

import contextvars
import logging

import structlog

_correlation_id: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "correlation_id", default=None
)
_session_id: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "session_id", default=None
)

_configured = False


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
    logging.basicConfig(format="%(message)s", level=logging.INFO)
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
        wrapper_class=structlog.make_filtering_bound_logger(logging.INFO),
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
