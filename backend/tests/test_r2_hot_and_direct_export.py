"""Tests for Step 3: R2 Hot-Tier early segments & Direct-to-R2 Distributed MP4 Export."""
from __future__ import annotations

import uuid
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from apps.api.export_jobs import export_jobs
from apps.api.routers import nodes as nodes_router
from apps.api.routers import recordings as recordings_router
from apps.api.routers._nodes_schemas import CompleteExportJobRequest, ExportJobClaimRequest
from packages.core.settings import get_settings


@pytest.mark.asyncio
async def test_claim_and_complete_direct_r2_export_job(monkeypatch) -> None:
    settings = get_settings()
    monkeypatch.setattr(settings, "r2_account_id", "acc1234567890abcdef")
    monkeypatch.setattr(settings, "r2_bucket", "streamkeeper-assets")
    monkeypatch.setattr(settings, "r2_access_key_id", "AK_R2_TEST")
    monkeypatch.setattr(settings, "r2_secret_access_key", "SK_R2_TEST")
    monkeypatch.setattr(settings, "r2_offload_exports", True)

    rec_id = uuid.uuid4()
    user_id = uuid.uuid4()
    job = export_jobs.create(rec_id, user_id, 120.0)
    job.playlist_url = f"/media/{rec_id}/index.m3u8?exp=9999999999&sig=abc&p=1"

    fake_node = SimpleNamespace(id=uuid.uuid4(), node_name="edge-r2-01", status="online")
    auth = nodes_router.AuthenticatedNode(fake_node, ["jobs", "upload"])

    try:
        claimed = await nodes_router.claim_export_job(
            ExportJobClaimRequest(node_name="edge-r2-01"),
            auth=auth,
            db=None,  # type: ignore[arg-type]
        )
        assert claimed["has_job"] is True
        j = claimed["job"]
        assert j["job_id"] == job.job_id
        assert j["direct_upload_key"] == f"exports/{job.job_id}.mp4"
        assert "X-Amz-Signature=" in j["direct_upload_url"]

        # Reject mismatched storage key
        with pytest.raises(HTTPException) as exc_bad_key:
            await nodes_router.complete_export_job(
                CompleteExportJobRequest(
                    job_id=job.job_id,
                    storage_key="exports/other.mp4",
                    size_bytes=1024,
                ),
                auth=auth,
            )
        assert exc_bad_key.value.status_code == 400

        # Mock verified R2 HEAD size
        async def fake_verify_size(_cfg, key: str) -> int:
            assert key == f"exports/{job.job_id}.mp4"
            return 250 * 1024 * 1024  # 250 MiB (> 100 MB Cloudflare Tunnel limit!)

        monkeypatch.setattr("packages.storage.r2_offload.verify_r2_object_size", fake_verify_size)

        done_res = await nodes_router.complete_export_job(
            CompleteExportJobRequest(
                job_id=job.job_id,
                storage_key=f"exports/{job.job_id}.mp4",
                size_bytes=250 * 1024 * 1024,
            ),
            auth=auth,
        )
        assert done_res["status"] == "ok"
        assert done_res["size_bytes"] == 250 * 1024 * 1024
        assert job.state == "done"
        assert job.remote_r2_key == f"exports/{job.job_id}.mp4"
        assert export_jobs.find_cached(rec_id, user_id=user_id) is job

        # get_export_job returns signed /media/exports/<job_id>.mp4?...&dl=1 URL for Edge R2 serving
        class _FakePresignStorage:
            async def presign_download(self, key: str, download: bool = False) -> str:
                return f"/media/{key}?exp=9999999999&sig=signedhex{'&dl=1' if download else ''}"

        monkeypatch.setattr(recordings_router, "get_storage", lambda *_a, **_kw: _FakePresignStorage())
        monkeypatch.setattr(recordings_router, "ensure_not_suspended", lambda *_a, **_kw: None)
        monkeypatch.setattr(recordings_router, "_ensure_export_allowed", lambda *_a, **_kw: None)

        status_out = await recordings_router.get_export_job(
            job.job_id,
            user=SimpleNamespace(id=user_id, role="owner", email="admin@example.com"),  # type: ignore[arg-type]
        )
        assert status_out["state"] == "done"
        assert status_out["download_url"] == (
            f"/media/exports/{job.job_id}.mp4?exp=9999999999&sig=signedhex&dl=1"
        )
    finally:
        export_jobs.jobs.pop(job.job_id, None)
