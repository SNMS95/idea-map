import atexit
import os
import shutil
import sys
import tempfile
from pathlib import Path

_APP = str(Path(__file__).resolve().parent.parent / "skills" / "ideamap" / "app")
if _APP not in sys.path:
    sys.path.insert(0, _APP)

# The focus and session files live on the user's machine, outside every project. No test may touch the real
# ones, so the whole test process (and every subprocess it starts) gets a private state folder of its own.
# A test that needs a state folder of its own patches IDEAMAP_STATE_DIR with `unittest.mock.patch.dict`.
_STATE_DIR = tempfile.mkdtemp(prefix="ideamap-test-state-")
os.environ["IDEAMAP_STATE_DIR"] = _STATE_DIR
atexit.register(shutil.rmtree, _STATE_DIR, ignore_errors=True)
