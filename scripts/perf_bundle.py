"""Measure raw + gzip frontend bundle bytes and the initial-load JS/CSS set.

Run after `npm run build` in frontend/:
    python scripts/perf_bundle.py
"""
from __future__ import annotations

import gzip
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "frontend" / "dist"
INDEX = DIST / "index.html"


def main() -> None:
    files = [p for p in DIST.rglob("*") if p.is_file()]
    raw_total = sum(p.stat().st_size for p in files)
    gz_total = sum(len(gzip.compress(p.read_bytes(), 9)) for p in files)

    html = INDEX.read_text(encoding="utf-8")
    initial = set(re.findall(r'(?:src|href)="(/assets/[^"]+)"', html))
    initial_paths = [DIST / ref.lstrip("/") for ref in initial]
    initial_paths = [p for p in initial_paths if p.exists()]
    initial_raw = sum(p.stat().st_size for p in initial_paths)
    initial_gz = sum(len(gzip.compress(p.read_bytes(), 9)) for p in initial_paths)

    print(f"files={len(files)} total_raw={raw_total} total_gzip={gz_total}")
    print(f"initial_assets={sorted(p.name for p in initial_paths)}")
    print(f"initial_raw={initial_raw} initial_gzip={initial_gz}")
    for p in sorted(files, key=lambda x: x.stat().st_size, reverse=True)[:8]:
        print(f"  {p.stat().st_size:>8} B raw  {len(gzip.compress(p.read_bytes(), 9)):>8} B gz  {p.name}")


if __name__ == "__main__":
    main()
