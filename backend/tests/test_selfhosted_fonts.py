"""Guard the self-hosted font setup (license + no render-blocking third party)."""
from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FRONTEND = ROOT / "frontend"


def test_fonts_are_self_hosted_with_licenses():
    html = (FRONTEND / "index.html").read_text(encoding="utf-8")
    assert "fonts.googleapis.com" not in html
    assert "fonts.gstatic.com" not in html

    css = (FRONTEND / "src/styles/fonts.css").read_text(encoding="utf-8")
    assert css.count("@font-face") == 20
    assert "font-display: swap" in css
    assert "/fonts/" in css

    fonts = FRONTEND / "public/fonts"
    assert len(list(fonts.glob("*.woff2"))) == 20
    for family in ("chakrapetch", "ibmplexmono", "ibmplexsans"):
        license_text = (fonts / f"OFL-{family}.txt").read_text(encoding="utf-8")
        assert "SIL Open Font License" in license_text

    caddy = (ROOT / "docker/Caddyfile").read_text(encoding="utf-8")
    assert "*.woff2" in caddy  # already-compressed fonts must not be re-encoded
