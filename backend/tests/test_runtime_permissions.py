import os

from apps import bootstrap


def test_prepare_runtime_permissions_chowns_only_app_data(monkeypatch, tmp_path):
    child_dir = tmp_path / "nested"
    child_dir.mkdir()
    child_file = child_dir / "cache.ts"
    child_file.write_bytes(b"segment")
    chowned = []

    monkeypatch.setattr(bootstrap, "RUNTIME_DATA_ROOTS", (str(tmp_path),))
    monkeypatch.setattr(os, "name", "posix")
    monkeypatch.setattr(os, "geteuid", lambda: 0, raising=False)
    monkeypatch.setattr(os, "chown", lambda path, uid, gid, **kwargs: chowned.append((path, uid, gid)), raising=False)

    bootstrap.prepare_runtime_permissions()

    assert {path for path, _, _ in chowned} == {str(tmp_path), str(child_dir), str(child_file)}
    assert all((uid, gid) == (10001, 10001) for _, uid, gid in chowned)


def test_prepare_runtime_permissions_requires_root(monkeypatch):
    monkeypatch.setattr(os, "name", "posix")
    monkeypatch.setattr(os, "geteuid", lambda: 10001, raising=False)

    try:
        bootstrap.prepare_runtime_permissions()
    except RuntimeError as exc:
        assert "must be prepared by root" in str(exc)
    else:
        raise AssertionError("permission preparation must fail when not root")
