import time
import pytest
from apps.api.routers.recordings import _export_sign, _export_verify
from packages.core.settings import get_settings
from packages.storage.local import LocalStorage

def test_export_signature_flow():
    # 1. Sign for recording A and verify A -> True
    recording_id_a = "11111111-1111-1111-1111-111111111111"
    exp_future = int(time.time()) + 300
    sig_a = _export_sign(recording_id_a, exp_future)
    assert _export_verify(recording_id_a, str(exp_future), sig_a) is True

    # 2. Use signature of A to verify different B -> False
    recording_id_b = "22222222-2222-2222-2222-222222222222"
    assert _export_verify(recording_id_b, str(exp_future), sig_a) is False

    # 3. exp in the past (correctly signed but expired) -> False
    exp_past = int(time.time()) - 10
    sig_past = _export_sign(recording_id_a, exp_past)
    assert _export_verify(recording_id_a, str(exp_past), sig_past) is False

    # 4. exp is not a number, empty, None -> False, doesn't raise
    assert _export_verify(recording_id_a, "abc", sig_a) is False
    assert _export_verify(recording_id_a, str(exp_future), "") is False
    assert _export_verify(recording_id_a, str(exp_future), None) is False

    # 5. Signature from LocalStorage._sign (per-file) -> _export_verify returns False
    settings = get_settings()
    store = LocalStorage(settings)
    
    file_key = f"recordings/{recording_id_a}/index.m3u8"
    file_sig = store._sign(file_key, exp_future, download=True)
    
    assert _export_verify(recording_id_a, str(exp_future), file_sig) is False
