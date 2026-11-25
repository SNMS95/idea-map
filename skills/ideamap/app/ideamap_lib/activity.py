"""Activity log: one jsonl line per write the app makes, so edits made in the browser can be told apart from the user's own."""
import json
import re
from pathlib import Path
from typing import List, Optional

from ideamap_lib.nodes import SLUG_RE, now_iso

LOG_NAME = ".ideamap-log"
SEEN_NAME = ".ideamap-seen"  # the byte offset in the log that `changes` has already reported
ACTION_RE = re.compile(r"[a-z]+\Z")


def log_event(folder: Path, action: str, node_id: str) -> None:
    """Append ``{"time", "action", "id"}`` to ``<folder>/.ideamap-log``.

    `action` is ``created``, ``updated`` or ``deleted``.
    """
    line = json.dumps({"time": now_iso(), "action": action, "id": node_id})
    with open(str(Path(folder) / LOG_NAME), "a", encoding="utf-8") as log:
        log.write(line + "\n")


def pending_changes(folder: Path) -> List[dict]:
    """Log entries added since the last call, oldest first; mark them as seen.

    Runs on every prompt (the plugin hook), so it must never fail: a missing folder or log gives
    ``[]``, unreadable or corrupt lines are skipped, and a log that shrank is read from the top.
    """
    folder = Path(folder)
    log_path, seen_path = folder / LOG_NAME, folder / SEEN_NAME
    try:
        size = log_path.stat().st_size
    except OSError:
        return []
    stored = _read_offset(seen_path)
    offset = stored if stored is not None and 0 <= stored <= size else 0  # beyond the end: the log was replaced
    try:
        with open(str(log_path), "rb") as log:
            log.seek(offset)
            data = log.read(size - offset)
    except OSError:
        return []
    data = data[: data.rfind(b"\n") + 1]  # a line still being written is picked up next time
    if offset + len(data) != stored:
        try:
            seen_path.write_text(str(offset + len(data)), encoding="utf-8")
        except OSError:
            pass  # read-only folder: the same entries are reported again next time, which beats crashing
    return [entry for entry in map(_parse_entry, data.split(b"\n")) if entry is not None]


def _read_offset(seen_path: Path) -> Optional[int]:
    try:
        return int(seen_path.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):  # missing, unreadable, not a number
        return None


def _parse_entry(raw: bytes) -> Optional[dict]:
    """The log entry in one line, or None when the line is not a well-formed entry.

    The action and id end up in text that Claude reads, so anything but a plain word and a
    valid node id (no newlines, no path separators) is treated as corrupt.
    """
    try:
        entry = json.loads(raw.decode("utf-8"))
    except ValueError:  # includes UnicodeDecodeError
        return None
    if not isinstance(entry, dict):
        return None
    action, node_id = entry.get("action"), entry.get("id")
    if not (isinstance(action, str) and ACTION_RE.match(action) and isinstance(node_id, str) and SLUG_RE.match(node_id)):
        return None
    return entry


def printable_path(path: Path) -> str:
    """`path` as one line of plain text: anything but a printable character becomes an escape.

    The text ends up in front of Claude (the hook's output), and a folder name can hold line
    breaks and instructions. Line breaks, other control characters and the Unicode line and
    paragraph separators are not printable, so ``\\n`` and the like replace them.
    """
    return "".join(c if c.isprintable() else c.encode("unicode_escape").decode("ascii") for c in str(path))


def format_changes(folder: Path, entries: List[dict]) -> str:
    """The text the hook shows Claude: a header, then one ``- <action> <path>`` line per change.

    Consecutive entries with the same action and id are listed once. The only text taken from the
    disk besides the (sanitized) action and id is the folder's path, shown through `printable_path`.
    """
    lines = ["ideamap: edits made in the app since your last turn (%s):" % printable_path(folder)]
    previous = None
    for entry in entries:
        key = (entry["action"], entry["id"])
        if key != previous:
            lines.append("- %s %s" % (key[0], printable_path(Path(folder) / (key[1] + ".md"))))
        previous = key
    return "\n".join(lines)
