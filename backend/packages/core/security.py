"""Scoped HMAC-SHA256 short-lived ticket signing and DB secret-at-rest encryption."""
from __future__ import annotations

import base64
import hashlib
import hmac
import time
from functools import lru_cache

from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

ENC_V1_PREFIX = "enc:v1:"
_DB_SECRET_SALT = b"streamkeeper-db-secret-salt-v1"
_DB_SECRET_INFO = b"streamkeeper:db-secret:v1"


@lru_cache(maxsize=8)
def _fernet_for_secret(secret_key: str) -> Fernet:
    hkdf = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=_DB_SECRET_SALT,
        info=_DB_SECRET_INFO,
    )
    derived = hkdf.derive(secret_key.encode("utf-8"))
    return Fernet(base64.urlsafe_b64encode(derived))


def _resolve_secret_key(secret_key: str | None) -> str:
    if secret_key is not None and secret_key:
        return secret_key
    from packages.core.settings import get_settings

    return get_settings().secret_key or "change-me"


def encrypt_db_secret(plaintext: str | None, *, secret_key: str | None = None) -> str | None:
    """Encrypt a sensitive DB column value using HKDF-SHA256 + Fernet (`enc:v1:` prefix)."""
    if plaintext is None or plaintext == "":
        return plaintext
    token = _fernet_for_secret(_resolve_secret_key(secret_key)).encrypt(
        plaintext.encode("utf-8")
    )
    return f"{ENC_V1_PREFIX}{token.decode('ascii')}"


def decrypt_db_secret(stored: str | None, *, secret_key: str | None = None) -> str | None:
    """Decrypt an `enc:v1:` DB secret; returns legacy plaintext values unchanged."""
    if stored is None or stored == "":
        return stored
    if not stored.startswith(ENC_V1_PREFIX):
        return stored
    try:
        raw_token = stored[len(ENC_V1_PREFIX) :].encode("ascii")
        return _fernet_for_secret(_resolve_secret_key(secret_key)).decrypt(raw_token).decode("utf-8")
    except (InvalidToken, UnicodeEncodeError, UnicodeDecodeError) as exc:
        raise ValueError("Failed to decrypt stored secret") from exc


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
