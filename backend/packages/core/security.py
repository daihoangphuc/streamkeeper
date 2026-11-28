"""Scoped HMAC-SHA256 short-lived ticket signing and verification."""
from __future__ import annotations

import hashlib
import hmac
import time


def sign_scoped_ticket(scope: str, subject: str, exp: int, secret: str) -> str:
    """Create a hex HMAC-SHA256 signature for `<scope>:<subject>:<exp>`."""
    msg = f"{scope}:{subject}:{exp}".encode()
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()


def verify_scoped_ticket(
    scope: str,
    subject: str,
    exp: int | str,
    sig: str,
    secret: str,
    *,
    now: int | None = None,
) -> bool:
    """Verify a scoped ticket signature and expiration without leaking the expected MAC."""
    try:
        exp_i = int(exp)
    except (TypeError, ValueError):
        return False
    current = int(time.time()) if now is None else now
    if exp_i < current:
        return False
    expected = sign_scoped_ticket(scope, subject, exp_i, secret)
    return hmac.compare_digest(expected, (sig or "").strip())
