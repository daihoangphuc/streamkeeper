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


def test_lazy_locale_loaders_clear_rejected_promises():
    i18n = I18N.read_text(encoding="utf-8")
    core_index = (ROOT / "frontend/src/lib/i18n/core/index.ts").read_text(encoding="utf-8")
    assert "CORE_LOADERS" in i18n
    assert 'import("./vi")' in core_index.replace("'", '"')
    assert ".catch(" in i18n  # no unhandled rejection
    assert "coreLoads.delete(lang)" in i18n  # rejected core promise is discarded -> retry possible
    assert "bundleLoads.delete(key)" in i18n  # rejected page bundle promise is discarded -> retry possible
