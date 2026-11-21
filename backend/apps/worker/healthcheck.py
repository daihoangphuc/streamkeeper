"""Container healthcheck for the unified worker.

The slim runtime image has no procps (pgrep/ps), so scan /proc directly for the
``python -m apps.worker.main`` process instead of adding a system package.
Ignore our own PID: this module is launched as ``python -m
apps.worker.healthcheck`` and must not match itself.
"""
from __future__ import annotations

import glob
import os

_MARKER = b"apps.worker.main"


def main() -> int:
    me = os.getpid()
    for path in glob.glob("/proc/[0-9]*/cmdline"):
        try:
            pid = int(path.split("/")[2])
            if pid == me:
                continue
            with open(path, "rb") as fh:
                cmdline = fh.read()
        except (OSError, ValueError):
            continue
        if _MARKER in cmdline:
            return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
