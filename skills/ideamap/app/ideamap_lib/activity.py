"""Activity log: one jsonl line per write the app makes, so edits made in the browser can be told apart from the user's own."""
import io
import json
import os
from pathlib import Path
from typing import List, Optional

from ideamap_lib import safeio
from ideamap_lib.nodes import SLUG_RE, now_iso

LOG_NAME = ".ideamap-log"
SEEN_NAME = ".ideamap-seen"  # the byte offset in the log that `changes` has already reported
ACTIONS = ("created", "updated", "deleted")  # the only actions that are ever printed
MAX_ID_LEN = 64  # longer ids are dropped: ideamap's own are at most 48 characters
MAX_PRINTED = 50  # entries printed per folder and run; the rest is only counted
MAX_OFFSET_BYTES = 64  # a stored offset is a short number
MAX_READ_BYTES = 1 << 20  # at most this much of the log is read per run: a planted huge log must not slow every prompt


def log_event(folder: Path, action: str, node_id: str) -> None:
    """Append ``{"time", "action", "id"}`` to ``<folder>/.ideamap-log``.

    `action` is ``created``, ``updated`` or ``deleted``. The log is best-effort and the folder may
    come from a cloned repository: when ``.ideamap-log`` is a symlink or not a regular file nothing
    is written (never through the link), and no error is raised for it.
    """
    line = (json.dumps({"time": now_iso(), "action": action, "id": node_id}) + "\n").encode("utf-8")
    try:
        fd = safeio.open_regular(Path(folder) / LOG_NAME, os.O_WRONLY | os.O_APPEND | os.O_CREAT)
    except safeio.UnsafeFileError:
        return
    with os.fdopen(fd, "ab") as log:
        log.write(line)


def pending_changes(folder: Path) -> List[dict]:
    """Log entries added since the last call, oldest first; mark them as seen.

    Runs on every prompt (the plugin hook), so it must never fail: a missing folder or log gives
    ``[]``, unreadable or corrupt lines are skipped, and a log that shrank is read from the top.
    The folder may come from a cloned repository, so neither file is read or written through a
    symlink: a log that is one (or is not a regular file) has no entries, a seen file that is one
    counts as missing and is then replaced by a real file (`safeio`).

    It also never reads more than `MAX_READ_BYTES` of the log per call, from the stored offset on,
    so that a planted multi-gigabyte log costs a bounded time and memory on every prompt. The
    read is cut after its last complete line and the offset only moves that far, so a big log is
    worked off over successive calls. A window with no line end at all (one line longer than the
    window) is skipped whole: the offset moves to the end of the window, nothing from it is
    reported, and the call after that goes on from there, so the log can never stall on it.
    """
    folder = Path(folder)
    log_path, seen_path = folder / LOG_NAME, folder / SEEN_NAME
    try:
        with os.fdopen(safeio.open_regular(log_path, os.O_RDONLY), "rb") as log:
            size = os.fstat(log.fileno()).st_size
            stored = _read_offset(seen_path)
            offset = stored if stored is not None and 0 <= stored <= size else 0  # beyond the end: the log was replaced
            log.seek(offset)
            data = log.read(min(size - offset, MAX_READ_BYTES))
    except OSError:  # missing, a symlink, a pipe, unreadable
        return []
    consumed = data.rfind(b"\n") + 1  # a line still being written is picked up next time
    if consumed == 0 and len(data) >= MAX_READ_BYTES:  # no line end in a whole window: skip it
        consumed, data = len(data), b""
    data = data[:consumed]
    if offset + consumed != stored:
        try:
            safeio.write_atomically(seen_path, str(offset + consumed).encode("ascii"))
        except OSError:
            pass  # read-only folder: the same entries are reported again next time, which beats crashing
    return [entry for entry in map(_parse_entry, io.BytesIO(data)) if entry is not None]


def _read_offset(seen_path: Path) -> Optional[int]:
    try:
        raw = safeio.read_regular(seen_path, MAX_OFFSET_BYTES + 1)
        return int(raw.decode("utf-8").strip()) if len(raw) <= MAX_OFFSET_BYTES else None
    except (OSError, ValueError):  # missing, a symlink, unreadable, not a number
        return None


def _parse_entry(raw: bytes) -> Optional[dict]:
    """The log entry in one line, or None when the line is not a well-formed entry.

    The action and id end up in text that Claude reads, so anything but one of `ACTIONS` and a
    valid node id (no newlines, no path separators, at most `MAX_ID_LEN` characters) is treated as
    corrupt: a planted log can otherwise print readable sentences as hyphenated "ids".
    """
    if b'"action"' not in raw or b'"id"' not in raw:  # junk, rejected without the cost of parsing it
        return None
    try:
        entry = json.loads(raw.decode("utf-8"))
    except ValueError:  # includes UnicodeDecodeError
        return None
    if not isinstance(entry, dict):
        return None
    action, node_id = entry.get("action"), entry.get("id")
    if not (action in ACTIONS and isinstance(node_id, str) and len(node_id) <= MAX_ID_LEN and SLUG_RE.match(node_id)):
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

    Consecutive entries with the same action and id are listed once, and at most `MAX_PRINTED`
    lines are printed: a last line ``- …and <N> more`` counts the rest. The only text taken from
    the disk besides the (sanitized) action and id is the folder's path, shown through `printable_path`.
    """
    lines = []
    previous = None
    for entry in entries:
        key = (entry["action"], entry["id"])
        if key != previous:
            lines.append("- %s %s" % (key[0], printable_path(Path(folder) / (key[1] + ".md"))))
        previous = key
    if len(lines) > MAX_PRINTED:
        lines[MAX_PRINTED:] = ["- \u2026and %d more" % (len(lines) - MAX_PRINTED)]
    header = "ideamap: edits made in the app since your last turn (%s):" % printable_path(folder)
    return "\n".join([header] + lines)
