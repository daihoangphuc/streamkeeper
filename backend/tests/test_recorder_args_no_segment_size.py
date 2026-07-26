import asyncio
from unittest.mock import AsyncMock, patch

import pytest

from apps.recorder_worker import supervisor


@pytest.mark.asyncio
async def test_start_ffmpeg_hls_no_segment_size():
    mock_process = AsyncMock(spec=asyncio.subprocess.Process)
    mock_process.pid = 12345
    mock_process.returncode = None

    # Helper to mock error log file open in supervisor
    import io
    from unittest.mock import MagicMock
    mock_file = MagicMock(spec=io.BufferedWriter)
    mock_file.close = MagicMock()
    mock_open = MagicMock(return_value=mock_file)

    with patch("asyncio.create_subprocess_exec", return_value=mock_process) as mock_exec, \
         patch("builtins.open", mock_open):

        await supervisor.start_ffmpeg_hls(
            url="http://example.com/live.m3u8",
            out_dir="/tmp/scratch",
            start_number=5,
            discontinuity=False,
            segment_seconds=6,
            headers={"User-Agent": "Mozilla/5.0"},
            proxy="http://127.0.0.1:8080"
        )

        mock_exec.assert_called_once()
        cmd = mock_exec.call_args[0]

        # Verify command arguments do NOT contain -hls_segment_size
        assert "-hls_segment_size" not in cmd
        assert "ffmpeg" in cmd
