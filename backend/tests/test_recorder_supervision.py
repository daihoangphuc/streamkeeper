import pytest

from apps.recorder_worker.main import _supervise_segment
from packages.adapters.base import AdapterError, ResolvedTarget, TargetNotFoundError


class ExitedProcess:
    async def wait(self):
        return 0


@pytest.fixture
def resolved_target():
    return ResolvedTarget(platform_code="tiktok", external_username="creator")


@pytest.mark.asyncio
async def test_retryable_live_check_error_keeps_recording_session_open(resolved_target):
    class Adapter:
        async def check_live(self, _target):
            raise AdapterError("temporary platform network error")

    assert await _supervise_segment(ExitedProcess(), Adapter(), resolved_target) == (True, False)


@pytest.mark.asyncio
async def test_missing_target_ends_recording_session(resolved_target):
    class Adapter:
        async def check_live(self, _target):
            raise TargetNotFoundError("creator no longer exists")

    assert await _supervise_segment(ExitedProcess(), Adapter(), resolved_target) == (False, False)


@pytest.mark.asyncio
async def test_unexpected_live_check_errors_propagate(resolved_target):
    class Adapter:
        async def check_live(self, _target):
            raise ValueError("adapter bug")

    with pytest.raises(ValueError, match="adapter bug"):
        await _supervise_segment(ExitedProcess(), Adapter(), resolved_target)
