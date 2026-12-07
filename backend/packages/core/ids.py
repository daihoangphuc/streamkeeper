"""Time-ordered RFC 9562 UUIDv7 generator for B-tree locality in SQLite/PostgreSQL.

Random UUIDv4 primary keys scatter inserts across random B-tree leaf pages,
causing ~50-67% page fill factors and 1.5-1.9x WAL write amplification once
tables outgrow page cache. UUIDv7 embeds a 48-bit Unix millisecond timestamp
plus a monotonic 12-bit sub-millisecond counter so inserts append sequentially
to the rightmost B-tree leaf while remaining 100% wire-compatible with
standard `uuid.UUID` columns.
"""
from __future__ import annotations

import os
import threading
import time
import uuid

_LOCK = threading.Lock()
_LAST_MS = 0
_LAST_SEQ = 0


def uuid7() -> uuid.UUID:
    """Return a monotonically increasing RFC 9562 UUIDv7."""
    global _LAST_MS, _LAST_SEQ

    now_ms = time.time_ns() // 1_000_000
    rand_bytes = os.urandom(10)

    with _LOCK:
        if now_ms > _LAST_MS:
            _LAST_MS = now_ms
            _LAST_SEQ = int.from_bytes(rand_bytes[:2], "big") & 0x0FFF
        else:
            _LAST_SEQ = (_LAST_SEQ + 1) & 0x0FFF
            if _LAST_SEQ == 0:
                _LAST_MS += 1
            now_ms = _LAST_MS
        seq = _LAST_SEQ

    # 48-bit unix_ts_ms | 4-bit version (0b0111) | 12-bit rand_a (monotonic seq)
    # | 2-bit variant (0b10) | 62-bit rand_b
    rand_b = int.from_bytes(rand_bytes[2:10], "big") & ((1 << 62) - 1)
    value = (
        ((now_ms & 0xFFFFFFFFFFFF) << 80)
        | (0x7 << 76)
        | ((seq & 0x0FFF) << 64)
        | (0x2 << 62)
        | rand_b
    )
    return uuid.UUID(int=value)
