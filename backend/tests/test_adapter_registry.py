"""Registry + adapter-isolation proof (no network, no DB)."""
from packages.adapters.base import PlatformAdapter
from packages.adapters.registry import AdapterRegistry


def test_registry_from_rows_and_protocol_conformance():
    registry = AdapterRegistry.from_rows(
        [("dummy", "packages.adapters.dummy.adapter.DummyAdapter")]
    )
    assert registry.codes() == ["dummy"]
    adapter = registry.get("dummy")
    assert adapter is not None
    assert isinstance(adapter, PlatformAdapter)
    assert adapter.platform_code == "dummy"
    assert registry.get("missing") is None
