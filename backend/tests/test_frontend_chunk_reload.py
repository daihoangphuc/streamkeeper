"""Guard the stale-chunk recovery wiring (F5)."""
from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MAIN = ROOT / "frontend/src/main.tsx"
I18N = ROOT / "frontend/src/lib/i18n.ts"


def test_preload_error_reloads_once():
    main = MAIN.read_text(encoding="utf-8")
    assert "vite:preloadError" in main
    assert "event.preventDefault()" in main
    assert 'PRELOAD_RELOAD_TS_KEY = "streamkeeper.preloadReloadTs"' in main
    assert "PRELOAD_RELOAD_COOLDOWN_MS" in main
    assert "sessionStorage.getItem(PRELOAD_RELOAD_TS_KEY)" in main
    assert "sessionStorage.setItem(PRELOAD_RELOAD_TS_KEY, String(now))" in main
    assert "window.location.reload()" in main


def test_english_loader_clears_rejected_promise():
    i18n = I18N.read_text(encoding="utf-8")
    assert 'import("./i18n.en")' in i18n.replace("'", '"')
    assert ".catch(" in i18n  # no unhandled rejection
    assert "enLoad = null" in i18n  # rejected promise is discarded -> retry possible
