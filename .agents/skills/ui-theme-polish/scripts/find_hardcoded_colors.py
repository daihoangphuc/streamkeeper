#!/usr/bin/env python3
"""Find theme-unaware color usage in a frontend codebase (no dependencies).

Why: light mode usually looks bad because colors were written once, for dark,
directly inside components. This script shows where that happened so the
refactor can move them into semantic tokens.

Usage:
  python find_hardcoded_colors.py <src_dir> [--ignore PATTERN ...] [--verbose] [--json]

  --ignore  substring of a path to skip, e.g. the file that DEFINES the tokens
            (tokens.css, theme.ts, tailwind.config.js). Repeatable.
  --verbose print every hit with file:line instead of per-file totals only.
  --json    machine-readable output.

Categories reported:
  hex            #fff, #0b0b10, #0b0b10cc
  functional     rgb()/rgba()/hsl()/hsla()/oklch()
  white-alpha    rgba(255,255,255,.x), hsla white, or Tailwind bg-white/10. Almost always a dark-only
                 border/overlay that turns invisible on a light background.
  tw-raw-color   Tailwind palette classes (bg-gray-900, text-slate-400, bg-white,
                 text-black ...) that bypass semantic tokens.
  tw-arbitrary   Tailwind arbitrary colors such as bg-[#111].
  tw-dark-variant  dark: utility sprawl. Many of these usually means every
                 component is carrying its own light/dark pair; tokens are better.
"""
import argparse
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

EXTS = {".css", ".scss", ".sass", ".less", ".js", ".jsx", ".ts", ".tsx",
        ".vue", ".svelte", ".html", ".astro", ".mdx"}
SKIP_DIRS = {"node_modules", ".git", "dist", "build", ".next", ".nuxt", ".svelte-kit",
             "coverage", ".turbo", "out", "vendor", "__pycache__", ".venv", "venv"}

PATTERNS = {
    "white-alpha": re.compile(r"(?:\b(?:bg|border|ring|divide|from|via|to|outline)-white/\d+|rgba?\(\s*255\s*[, ]\s*255\s*[, ]\s*255\s*[,/]\s*[\d.]+%?\s*\)|hsla?\(\s*0\s*[, ]\s*0%\s*[, ]\s*100%\s*[,/]\s*[\d.]+%?\s*\))", re.I),
    "hex": re.compile(r"(?<![\w&])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b(?![\w-])"),
    "functional": re.compile(r"\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*[^)]*\)", re.I),
    "tw-arbitrary": re.compile(r"\b(?:bg|text|border|ring|fill|stroke|from|via|to|shadow|divide|outline|decoration|accent|caret)-\[(?:#|rgb|hsl|oklch)[^\]]*\]"),
    "tw-raw-color": re.compile(
        r"\b(?:bg|text|border|ring|fill|stroke|from|via|to|divide|outline|decoration|placeholder)-"
        r"(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|white|black)\b(?!/)"),
    "tw-dark-variant": re.compile(r"\bdark:[\w\-\[\]#/.:%]+"),
}


def iter_files(root: Path, ignores):
    for path in root.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in EXTS:
            continue
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        s = str(path)
        if any(i in s for i in ignores):
            continue
        yield path


def scan(root: Path, ignores):
    hits = []  # (file, line_no, category, text)
    for path in iter_files(root, ignores):
        try:
            lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
        except OSError:
            continue
        for no, line in enumerate(lines, 1):
            taken = []  # spans already claimed by a more specific category
            for cat in ("white-alpha", "tw-arbitrary", "hex", "functional", "tw-raw-color", "tw-dark-variant"):
                for m in PATTERNS[cat].finditer(line):
                    span = m.span()
                    if cat in ("hex", "functional") and any(a <= span[0] < b or a < span[1] <= b for a, b in taken):
                        continue
                    taken.append(span)
                    hits.append((str(path), no, cat, m.group(0)))
    return hits


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("src")
    ap.add_argument("--ignore", action="append", default=[])
    ap.add_argument("--verbose", action="store_true")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    root = Path(a.src)
    if not root.exists():
        sys.exit(f"Not found: {root}")
    hits = scan(root, a.ignore)

    per_file = defaultdict(Counter)
    totals = Counter()
    for f, _, cat, _ in hits:
        per_file[f][cat] += 1
        totals[cat] += 1

    if a.json:
        print(json.dumps({
            "totals": totals,
            "files": {f: dict(c) for f, c in per_file.items()},
            "hits": [{"file": f, "line": n, "category": c, "text": t} for f, n, c, t in hits],
        }, indent=2))
        return

    if not hits:
        print("No theme-unaware color usage found.")
        return

    print("== Totals ==")
    for cat, n in totals.most_common():
        print(f"  {cat:16} {n}")
    print("\n== Files, most affected first (fix these through tokens, not one by one) ==")
    for f, c in sorted(per_file.items(), key=lambda kv: -sum(kv[1].values())):
        detail = ", ".join(f"{k}:{v}" for k, v in c.most_common())
        print(f"  {sum(c.values()):4}  {f}  [{detail}]")

    if a.verbose:
        print("\n== Hits ==")
        for f, n, cat, t in hits:
            print(f"  {f}:{n}  {cat:15} {t}")

    ordered = [h for h in hits if h[2] == "white-alpha"]
    if ordered:
        print(f"\nNote: {len(ordered)} white-alpha color(s) found. These usually vanish on light backgrounds; "
              "replace with a border/overlay token that has a light-mode value.")


if __name__ == "__main__":
    main()
