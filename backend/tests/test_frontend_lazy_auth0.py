"""Guard: @auth0/auth0-react must live in a lazy chunk when Auth0 is optional."""
from __future__ import annotations

from pathlib import Path

LIB = Path(__file__).resolve().parents[2] / "frontend/src/lib"


def test_auth0_library_is_lazy():
    public_api = (LIB / "auth0.tsx").read_text(encoding="utf-8")
    assert 'from "@auth0/auth0-react"' not in public_api  # no static import in initial bundle
    assert 'import("./auth0-heavy")' in public_api.replace("'", '"')
    heavy = (LIB / "auth0-heavy.tsx").read_text(encoding="utf-8")
    assert 'from "@auth0/auth0-react"' in heavy
    shared = (LIB / "auth0-shared.ts").read_text(encoding="utf-8")
    assert "import type { User as Auth0User }" in shared  # type-only, erased at build
