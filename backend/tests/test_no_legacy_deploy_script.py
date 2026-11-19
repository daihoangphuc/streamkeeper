"""Guard against reintroducing the unreferenced legacy deploy script."""
from __future__ import annotations

from pathlib import Path


def test_legacy_deploy_script_is_absent() -> None:
    root = Path(__file__).resolve().parents[2]
    assert not (root / "docker/scripts/deploy_prod.sh").exists()
    # The supported deploy path is .github/workflows/deploy.yml + cleanup_images.sh.
    assert (root / ".github/workflows/deploy.yml").exists()
    assert (root / "docker/scripts/cleanup_images.sh").exists()
