"""Legacy postprocess entrypoint pointer.

Use the unified worker entrypoint instead:
    python -m apps.worker.main
"""
from __future__ import annotations

import asyncio
from apps.postprocess_worker.jobs import postprocess_loop


if __name__ == "__main__":
    asyncio.run(postprocess_loop())
