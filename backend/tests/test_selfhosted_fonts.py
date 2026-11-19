"""Guard the self-hosted font setup (license + no render-blocking third party)."""
from __future__ import annotations

import hashlib
import re
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FRONTEND = ROOT / "frontend"
_FONT_RE = re.compile(r"^(?P<family>.+)-(?P<weight>\d{3})-(?P<subset>latin|vietnamese)\.woff2$")
_STATIC_FAMILIES = ("chakra-petch", "ibm-plex-mono")
_VARIABLE_FAMILIES = ("ibm-plex-sans",)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_fonts_are_self_hosted_with_licenses():
    html = (FRONTEND / "index.html").read_text(encoding="utf-8")
    assert "fonts.googleapis.com" not in html
    assert "fonts.gstatic.com" not in html

    css = (FRONTEND / "src/styles/fonts.css").read_text(encoding="utf-8")
    # 6 Chakra Petch + 6 Plex Mono (static) + 2 Plex Sans (variable, one per subset).
    assert css.count("@font-face") == 14
    assert "font-display: swap" in css
    assert "/fonts/" in css
    assert "font-weight: 400 700" in css  # variable font range, not 4 duplicate rules

    fonts = FRONTEND / "public/fonts"
    assert len(list(fonts.glob("*.woff2"))) == 20
    for family in ("chakrapetch", "ibmplexmono", "ibmplexsans"):
        license_text = (fonts / f"OFL-{family}.txt").read_text(encoding="utf-8")
        assert "SIL Open Font License" in license_text

    caddy = (ROOT / "docker/Caddyfile").read_text(encoding="utf-8")
    assert "*.woff2" in caddy  # already-compressed fonts must not be re-encoded


def test_font_weights_are_distinct_for_static_families_and_shared_for_variable():
    """F3 clarification: IBM Plex Sans is a variable font (fvar wght 100-700),
    so identical bytes across its weights are CORRECT. Static families must
    still have a distinct file per weight -- that is the real copy-error guard.
    """
    fonts = FRONTEND / "public/fonts"
    by_group: dict[tuple[str, str], dict[str, str]] = defaultdict(dict)
    for path in fonts.glob("*.woff2"):
        match = _FONT_RE.match(path.name)
        assert match is not None, f"unexpected font filename: {path.name}"
        by_group[(match["family"], match["subset"])][match["weight"]] = _sha256(path)

    for family in _STATIC_FAMILIES:
        for (family_key, subset), weights in by_group.items():
            if family_key != family:
                continue
            assert len(weights) == 3
            assert len(set(weights.values())) == len(weights), (
                f"{family}/{subset}: static weights must have different bytes"
            )

    for family in _VARIABLE_FAMILIES:
        groups = [v for (f, _), v in by_group.items() if f == family]
        assert len(groups) == 2  # latin + vietnamese
        for weights in groups:
            assert set(weights) == {"400", "500", "600", "700"}
            assert len(set(weights.values())) == 1, (
                f"{family}: variable font must share one file per subset"
            )

    # Optional, non-required: verify the variable axis when fontTools is present.
    try:
        from fontTools.ttLib import TTFont  # type: ignore[import-not-found]
    except ImportError:
        return
    for path in sorted(fonts.glob("ibm-plex-sans-*.woff2")):
        tt = TTFont(str(path))
        assert "fvar" in tt, f"{path.name} must be a variable font"
        assert any(axis.axisTag == "wght" for axis in tt["fvar"].axes)
