"""In-process queue for post-processing jobs."""
from __future__ import annotations

import asyncio

finalize_queue: asyncio.Queue[str] = asyncio.Queue()
