"""Activity log: one jsonl line per write the app makes, so edits made in the browser can be told apart from the user's own."""
import json
from pathlib import Path

from ideamap_lib.nodes import now_iso

LOG_NAME = ".ideamap-log"


def log_event(folder: Path, action: str, node_id: str) -> None:
    """Append ``{"time", "action", "id"}`` to ``<folder>/.ideamap-log``.

    `action` is ``created``, ``updated`` or ``deleted``.
    """
    line = json.dumps({"time": now_iso(), "action": action, "id": node_id})
    with open(str(Path(folder) / LOG_NAME), "a", encoding="utf-8") as log:
        log.write(line + "\n")
