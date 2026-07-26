"""Make the project root importable for tests."""
import datetime
import sys
from datetime import timezone
from pathlib import Path

# datetime.UTC only exists from Python 3.11. The Docker images run 3.11+, but a
# local venv may be older, so shim it rather than fail collection. If this ever
# fires in CI it means the runtime drifted away from the container.
if not hasattr(datetime, "UTC"):
    datetime.UTC = timezone.utc

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
