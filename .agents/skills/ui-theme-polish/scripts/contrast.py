#!/usr/bin/env python3
"""WCAG contrast helper for theme work (no dependencies).

Usage:
  python contrast.py ratio <fg> <bg> [<fg2> <bg2> ...]
      Print the contrast ratio and AA/AAA verdicts for each fg/bg pair.

  python contrast.py shade <color> <bg> [--target 4.5]
      Keep the hue and chroma of <color> but move its lightness (in OKLCH)
      until it reaches the target contrast against <bg>. Use it to derive the
      "accent as text" shade for light mode from a bright brand accent.

Colors are hex: #rgb, #rrggbb. Exit code 1 if any `ratio` pair fails AA
for normal text (4.5:1), so it can be used in checks.
"""
import argparse
import math
import sys


def parse_hex(s: str):
    s = s.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        raise ValueError(f"Expected #rgb or #rrggbb, got {s!r}")
    return tuple(int(s[i:i + 2], 16) / 255 for i in (0, 2, 4))


def to_hex(rgb):
    return "#" + "".join(f"{max(0, min(255, round(c * 255))):02X}" for c in rgb)


def _lin(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _delin(c):
    c = max(0.0, min(1.0, c))
    return 12.92 * c if c <= 0.0031308 else 1.055 * (c ** (1 / 2.4)) - 0.055


def luminance(rgb):
    r, g, b = (_lin(c) for c in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def ratio(fg, bg):
    l1, l2 = luminance(fg), luminance(bg)
    hi, lo = max(l1, l2), min(l1, l2)
    return (hi + 0.05) / (lo + 0.05)


# --- OKLCH conversion (Björn Ottosson) ---
def rgb_to_oklch(rgb):
    r, g, b = (_lin(c) for c in rgb)
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
    l_, m_, s_ = (x ** (1 / 3) for x in (l, m, s))
    L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_
    a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_
    b2 = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
    return L, math.hypot(a, b2), math.atan2(b2, a)


def oklch_to_rgb(L, C, h):
    a, b = C * math.cos(h), C * math.sin(h)
    l_ = L + 0.3963377774 * a + 0.2158037573 * b
    m_ = L - 0.1055613458 * a - 0.0638541728 * b
    s_ = L - 0.0894841775 * a - 1.2914855480 * b
    l, m, s = l_ ** 3, m_ ** 3, s_ ** 3
    r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
    g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
    bl = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    return tuple(_delin(c) for c in (r, g, bl))


def cmd_ratio(args):
    if len(args.colors) % 2:
        sys.exit("ratio needs fg/bg pairs (an even number of colors)")
    failed = False
    for i in range(0, len(args.colors), 2):
        fg_s, bg_s = args.colors[i], args.colors[i + 1]
        r = ratio(parse_hex(fg_s), parse_hex(bg_s))
        aa, aa_large, aaa = r >= 4.5, r >= 3.0, r >= 7.0
        failed |= not aa
        print(f"{fg_s} on {bg_s}: {r:5.2f}:1  "
              f"text AA {'PASS' if aa else 'FAIL'} | "
              f"large text/UI AA {'PASS' if aa_large else 'FAIL'} | "
              f"AAA {'PASS' if aaa else 'fail'}")
    sys.exit(1 if failed else 0)


def cmd_shade(args):
    color, bg = parse_hex(args.color), parse_hex(args.bg)
    L0, C0, h = rgb_to_oklch(color)
    bg_lum = luminance(bg)
    # Light backgrounds need darker text, dark backgrounds need lighter text.
    direction = -1 if bg_lum > 0.4 else 1
    L = L0
    for _ in range(400):
        # Reduce chroma only if the color falls out of the sRGB gamut.
        c = C0
        rgb = oklch_to_rgb(L, c, h)
        while any(v <= 0.0 or v >= 1.0 for v in rgb) and c > 0.001:
            c *= 0.97
            rgb = oklch_to_rgb(L, c, h)
        if ratio(rgb, bg) >= args.target:
            print(f"{to_hex(color)} -> {to_hex(rgb)}  "
                  f"({ratio(rgb, bg):.2f}:1 on {to_hex(bg)}, target {args.target}:1)")
            return
        L += direction * 0.005
        if not 0 <= L <= 1:
            break
    sys.exit(f"Could not reach {args.target}:1 against {args.bg} while keeping the hue.")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("ratio")
    r.add_argument("colors", nargs="+")
    r.set_defaults(fn=cmd_ratio)
    s = sub.add_parser("shade")
    s.add_argument("color")
    s.add_argument("bg")
    s.add_argument("--target", type=float, default=4.5)
    s.set_defaults(fn=cmd_shade)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
