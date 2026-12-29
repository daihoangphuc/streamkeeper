"""Selective R2 segment backfill CLI.

Marks the HLS segment/init rows of ONE chosen recording as
``TelegramObject.r2_state='pending'`` so the worker ``r2_mirror`` loop mirrors
them under ``hot/<key>``. Use ``--drain`` to also process them immediately in
this process (bounded by ``R2_OFFLOAD_FULL_MAX_GB`` / max attempts).

Usage (inside the backend/worker container, cwd=backend):
    python -m apps.r2_backfill <recording_id> [--force] [--drain]
"""
from __future__ import annotations

import argparse
import asyncio
import sys

from apps.postprocess_worker.r2_mirror import (
    drain_r2_mirror,
    mark_recording_for_r2_backfill,
)
from packages.core.settings import get_settings
from packages.storage.r2_offload import (
    close_shared_r2_http_client,
    get_r2_segments_mode,
    is_r2_configured,
)


async def _run(args: argparse.Namespace) -> int:
    settings = get_settings()
    mode = get_r2_segments_mode(settings)
    if mode == "off" or not is_r2_configured(settings):
        print(
            "R2 segment offload is disabled or R2 is not configured "
            f"(R2_OFFLOAD_SEGMENTS_MODE={mode}).",
            file=sys.stderr,
        )
        return 2
    from packages.db.session import ensure_schema_compatibility

    await ensure_schema_compatibility()
    try:
        marked = await mark_recording_for_r2_backfill(
            args.recording_id, force=bool(args.force)
        )
    except (LookupError, ValueError) as exc:
        print(f"Backfill failed: {exc}", file=sys.stderr)
        return 1
    print(f"Marked {marked} segment/init object(s) pending for R2 mirror.")
    if args.drain:
        totals = await drain_r2_mirror(max_passes=int(args.max_passes))
        print(
            "Drain complete: "
            f"mirrored={totals['mirrored']} failed={totals['failed']} "
            f"budget_skipped={totals['budget_skipped']} passes={totals['passes']}"
        )
    else:
        print("The worker r2_mirror loop will process pending rows in the background.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m apps.r2_backfill",
        description="Mark one recording's segments pending for R2 hot/ mirroring.",
    )
    parser.add_argument("recording_id", help="RecordingFile UUID to backfill")
    parser.add_argument(
        "--force",
        action="store_true",
        help="Also re-mark already-mirrored rows (resets attempts).",
    )
    parser.add_argument(
        "--drain",
        action="store_true",
        help="Process pending rows synchronously after marking.",
    )
    parser.add_argument(
        "--max-passes",
        type=int,
        default=1000,
        help="Pass limit when --drain is used (default 1000).",
    )
    args = parser.parse_args(argv)

    async def _entry() -> int:
        try:
            return await _run(args)
        finally:
            try:
                await close_shared_r2_http_client()
            except Exception:  # noqa: BLE001
                pass

    return asyncio.run(_entry())


if __name__ == "__main__":
    raise SystemExit(main())
