"""Guard the self-hosted font setup (license + no render-blocking third party)."""
from __future__ import annotations

import hashlib
import re
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FRONTEND = ROOT / "frontend"
_STATIC_FONT_RE = re.compile(r"^(?P<family>ibm-plex-mono)-(?P<weight>\d{3})-(?P<subset>latin|vietnamese)\.woff2$")
_VARIABLE_FONT_RE = re.compile(
    r"^(?P<family>space-grotesk|inter)-(?P<subset>latin|latin-ext|vietnamese|cyrillic)\.woff2$"
)
_STATIC_FAMILIES = ("ibm-plex-mono",)
_VARIABLE_FAMILY_SUBSETS = {
    "space-grotesk": {"latin", "latin-ext", "vietnamese"},
    "inter": {"latin", "latin-ext", "vietnamese", "cyrillic"},
}


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_fonts_are_self_hosted_with_licenses():
    html = (FRONTEND / "index.html").read_text(encoding="utf-8")
    assert "fonts.googleapis.com" not in html
    assert "fonts.gstatic.com" not in html

    css = (FRONTEND / "src/styles/fonts.css").read_text(encoding="utf-8")
    # 3 Space Grotesk (variable) + 4 Inter (variable) + 6 IBM Plex Mono (static).
    assert css.count("@font-face") == 13
    assert "font-display: swap" in css
    assert "/fonts/" in css
    assert "font-weight: 500 700" in css  # Space Grotesk variable range
    assert "font-weight: 400 700" in css  # Inter variable range

    fonts = FRONTEND / "public/fonts"
    on_disk = {p.name for p in fonts.glob("*.woff2")}
    # 3 Space Grotesk + 4 Inter + 6 IBM Plex Mono (1:1 with @font-face rules).
    assert len(on_disk) == 13
    referenced = set(re.findall(r"""url\(["']/fonts/([^"']+\.woff2)["']\)""", css))
    assert referenced == on_disk, "public/fonts/*.woff2 must match fonts.css 1:1 with no orphaned copies"
    for family in ("spacegrotesk", "inter", "ibmplexmono"):
        license_text = (fonts / f"OFL-{family}.txt").read_text(encoding="utf-8")
        assert "SIL Open Font License" in license_text

    caddy = (ROOT / "docker/Caddyfile").read_text(encoding="utf-8")
    assert "*.woff2" in caddy  # already-compressed fonts must not be re-encoded


def test_font_weights_are_distinct_for_static_families_and_shared_for_variable():
    """Space Grotesk and Inter are variable fonts (single file per subset with fvar wght axis),
    avoiding redundant per-weight copies. Static families (IBM Plex Mono) must keep 3 distinct
    weight files per subset as a copy-error guard.
    """
    fonts = FRONTEND / "public/fonts"
    static_groups: dict[tuple[str, str], dict[str, str]] = defaultdict(dict)
    variable_groups: dict[str, dict[str, str]] = defaultdict(dict)

    for path in fonts.glob("*.woff2"):
        if match := _STATIC_FONT_RE.match(path.name):
            static_groups[(match["family"], match["subset"])][match["weight"]] = _sha256(path)
        elif match := _VARIABLE_FONT_RE.match(path.name):
            variable_groups[match["family"]][match["subset"]] = _sha256(path)
        else:
            raise AssertionError(f"unexpected font filename: {path.name}")

    for family in _STATIC_FAMILIES:
        matched_subsets = [
            (subset, weights)
            for (family_key, subset), weights in static_groups.items()
            if family_key == family
        ]
        assert len(matched_subsets) == 2  # latin + vietnamese
        for subset, weights in matched_subsets:
            assert set(weights) == {"400", "500", "600"}
            assert len(set(weights.values())) == len(weights), (
                f"{family}/{subset}: static weights must have different bytes"
            )

    for family, expected_subsets in _VARIABLE_FAMILY_SUBSETS.items():
        subsets = variable_groups[family]
        assert set(subsets) == expected_subsets, (
            f"{family}: expected variable subsets {sorted(expected_subsets)}, got {sorted(subsets)}"
        )
        assert len(set(subsets.values())) == len(subsets), (
            f"{family}: variable subsets must have distinct bytes"
        )

    # Optional, non-required: verify the variable axis when fontTools is present.
    try:
        from fontTools.ttLib import TTFont  # type: ignore[import-not-found]
    except ImportError:
        return
    for family in _VARIABLE_FAMILY_SUBSETS:
        for path in sorted(fonts.glob(f"{family}-*.woff2")):
            tt = TTFont(str(path))
            assert "fvar" in tt, f"{path.name} must be a variable font"
            assert any(axis.axisTag == "wght" for axis in tt["fvar"].axes)
