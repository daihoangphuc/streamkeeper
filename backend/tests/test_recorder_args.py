import asyncio
import os
import tempfile
from unittest.mock import AsyncMock, patch

import pytest

from apps.recorder_worker import supervisor


@pytest.mark.asyncio
async def test_start_ffmpeg_hls_args():
    # Mock create_subprocess_exec
    mock_process = AsyncMock(spec=asyncio.subprocess.Process)
    mock_process.pid = 12345
    mock_process.returncode = None

    with patch("asyncio.create_subprocess_exec", return_value=mock_process) as mock_exec, \
         patch("builtins.open", mock_open_err()):

        # Test 1: basic call, discontinuity = False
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

        # Verify specific arguments
        assert "ffmpeg" in cmd
        assert "-threads" in cmd
        assert cmd[cmd.index("-threads") + 1] == "1"
        assert "-probesize" in cmd
        assert "-analyzeduration" in cmd

        # Ensure reconnect and timeout options exist
        assert "-rw_timeout" in cmd
        assert "20000000" in cmd

        # Check HLS settings
        assert "-hls_time" in cmd
        idx = cmd.index("-hls_time")
        assert cmd[idx + 1] == "6"

        assert "-hls_list_size" in cmd
        idx = cmd.index("-hls_list_size")
        assert cmd[idx + 1] == "0"

        assert "-hls_segment_type" in cmd
        idx = cmd.index("-hls_segment_type")
        assert cmd[idx + 1] == "mpegts"

        assert "-start_number" in cmd
        idx = cmd.index("-start_number")
        assert cmd[idx + 1] == "5"

        # Check codec copy and NO transcode
        assert "-c" in cmd
        idx = cmd.index("-c")
        assert cmd[idx + 1] == "copy"
        assert not any("libx264" in arg for arg in cmd)
        assert not any("preset" in arg for arg in cmd)

        # Check flags (no discont_start)
        assert "-hls_flags" in cmd
        idx = cmd.index("-hls_flags")
        flags = cmd[idx + 1]
        assert "append_list" in flags
        assert "omit_endlist" in flags
        assert "independent_segments" in flags
        assert "temp_file" in flags
        assert "discont_start" not in flags

        # Test 2: discontinuity = True
        mock_exec.reset_mock()
        await supervisor.start_ffmpeg_hls(
            url="http://example.com/live.m3u8",
            out_dir="/tmp/scratch",
            start_number=10,
            discontinuity=True,
            segment_seconds=6,
        )

        mock_exec.assert_called_once()
        cmd = mock_exec.call_args[0]

        assert "-hls_flags" in cmd
        idx = cmd.index("-hls_flags")
        flags = cmd[idx + 1]
        assert "discont_start" in flags

        assert "-start_number" in cmd
        idx = cmd.index("-start_number")
        assert cmd[idx + 1] == "10"


def test_next_segment_index():
    with tempfile.TemporaryDirectory() as tmpdir:
        # Empty dir -> index 0
        assert supervisor.next_segment_index(tmpdir) == 0

        # Directory with segments
        with open(os.path.join(tmpdir, "seg_00000.ts"), "w") as f:
            f.write("dummy")
        assert supervisor.next_segment_index(tmpdir) == 1

        # Write gap segment
        with open(os.path.join(tmpdir, "seg_00007.ts"), "w") as f:
            f.write("dummy")
        # should find max index and add 1 -> 7 + 1 = 8
        assert supervisor.next_segment_index(tmpdir) == 8

        # Tmp files should be ignored
        with open(os.path.join(tmpdir, "seg_00009.ts.tmp"), "w") as f:
            f.write("dummy")
        assert supervisor.next_segment_index(tmpdir) == 8


# Helper to mock error log file open in supervisor
def mock_open_err():
    import io
    from unittest.mock import MagicMock
    mock_file = MagicMock(spec=io.BufferedWriter)
    mock_file.close = MagicMock()
    return MagicMock(return_value=mock_file)
