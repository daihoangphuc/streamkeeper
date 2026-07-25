import time
import urllib.parse
import pytest

from packages.core.settings import Settings
from packages.storage.local import LocalStorage


@pytest.fixture
def store():
    settings = Settings(
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
        s3_presign_expiry_seconds=3600
    )
    return LocalStorage(settings)


@pytest.mark.asyncio
async def test_presign_prefix_verify(store):
    key = "tiktok/user1/session123/index.m3u8"
    
    # 1. Presign and verify manifest itself
    signed_url = await store.presign_prefix(key)
    assert "p=1" in signed_url
    
    parsed = urllib.parse.urlparse(signed_url)
    params = urllib.parse.parse_qs(parsed.query)
    
    exp = params["exp"][0]
    sig = params["sig"][0]
    
    assert store.verify_prefix(key, exp, sig) is True
    
    # 2. Verify sibling segment with the same signature
    sibling_key = "tiktok/user1/session123/seg_00042.ts"
    assert store.verify_prefix(sibling_key, exp, sig) is True
    
    # 3. Verify key from DIFFERENT session
    other_key = "tiktok/user1/session999/seg_00000.ts"
    assert store.verify_prefix(other_key, exp, sig) is False
    
    # 4. Verify expired signature
    past_exp = str(int(time.time()) - 10)
    # Generate signature for past expiry
    past_sig = store._sign_prefix(store.prefix_of(key), int(past_exp))
    assert store.verify_prefix(key, past_exp, past_sig) is False
    
    # 5. Verify invalid/malformed exp
    assert store.verify_prefix(key, "not-a-number", sig) is False
    assert store.verify_prefix(key, exp, "") is False


@pytest.mark.asyncio
async def test_signature_separation(store):
    key = "tiktok/user1/session123/index.m3u8"
    exp = int(time.time()) + 3600
    
    # Generate per-file signature
    file_sig = store._sign(key, exp, download=False)
    # Verify prefix with per-file signature should fail
    assert store.verify_prefix(key, str(exp), file_sig) is False
    
    # Generate prefix signature
    prefix_sig = store._sign_prefix(store.prefix_of(key), exp)
    # Verify file with prefix signature should fail
    assert store.verify(key, str(exp), prefix_sig, download=False) is False
