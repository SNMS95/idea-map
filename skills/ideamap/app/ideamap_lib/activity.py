"""Activity log: one jsonl line per write the app makes, so edits made in the browser can be told apart from the user's own."""
import json
import os
import re
import stat
from pathlib import Path
from typing import List, Optional

from ideamap_lib import safeio
from ideamap_lib.nodes import SLUG_RE, now_iso

LOG_NAME = ".ideamap-log"
SEEN_NAME = ".ideamap-seen"  # the byte offset in the log that `changes` has already reported
ACTIONS = ("created", "updated", "deleted", "expand")  # the only actions that are ever printed
MAX_ID_LEN = 64  # longer ids are dropped: ideamap's own are at most 48 characters
MAX_PRINTED = 50  # entries printed per folder and run; the rest is only counted
MAX_OFFSET_BYTES = 64  # a stored offset is a short number
MAX_READ_BYTES = 1 << 20  # at most this much of the log is read per run: a planted huge log must not slow every prompt
MAX_LINE_BYTES = 1024  # a longer line is dropped without parsing it: log_event writes under 150 bytes
MAX_NUMBER_CHARS = 20  # a longer number inside a line is refused before it is converted (3.9: quadratic time)

# A line that can be an entry at all: it names one of the actions and an id that is a slug, anywhere in the
# line. Searched for over the whole window at C speed, so lines of any other kind (junk made to be cheap to
# write and costly to parse) are never even split off, let alone parsed; the real checks are in `_parse_entry`.
_CANDIDATE_RE = re.compile(
    rb'^(?=[^\n]*"action"[ \t]*:[ \t]*"(?:created|updated|deleted|expand)")'
    rb'(?=[^\n]*"id"[ \t]*:[ \t]*"[a-z0-9-]{1,64}")[^\n]*$',
    re.MULTILINE,
)


def log_event(folder: Path, action: str, node_id: str) -> bool:
    """Append ``{"time", "action", "id"}`` to ``<folder>/.ideamap-log``.

    `action` is one of `ACTIONS`: what was done to the idea, or ``expand``, a request for a write-up of it. The log
    is best-effort and the folder may come from a cloned repository: when ``.ideamap-log`` is a symlink or not a
    regular file nothing is written (never through the link), and no error is raised for it; the result is then False.
    """
    line = (json.dumps({"time": now_iso(), "action": action, "id": node_id}) + "\n").encode("utf-8")
    try:
        fd = safeio.open_regular(Path(folder) / LOG_NAME, os.O_WRONLY | os.O_APPEND | os.O_CREAT)
    except safeio.UnsafeFileError:
        return False
    with os.fdopen(fd, "ab") as log:
        log.write(line)
    return True


class Pending:
    """What `read_pending` found in one folder: `entries`, which `commit` marks as seen.

    The two steps are apart so that a caller can build its output first and only then give up the
    entries: when something fails in between, they are reported again next time, not lost.
    """

    def __init__(self, entries: List[dict], seen_path: Path, stored: Optional[int], new_offset: int,
                 read_bytes: int, candidates: int) -> None:
        self.entries = entries
        self.read_bytes = read_bytes  # how much of the log was read (0: nothing new)
        self.candidates = candidates  # how many lines looked like entries and were examined
        self._seen_path, self._stored, self._new_offset = seen_path, stored, new_offset

    def commit(self) -> None:
        """Store the new offset, atomically and never through a symlink; a failure is swallowed."""
        if self._new_offset != self._stored:
            try:
                safeio.write_atomically(self._seen_path, str(self._new_offset).encode("ascii"))
            except OSError:
                pass  # read-only folder: the same entries are reported again next time, which beats crashing
            self._stored = self._new_offset


def pending_changes(folder: Path) -> List[dict]:
    """Log entries added since the last call, oldest first; mark them as seen (`read_pending`, then `commit`)."""
    pending = read_pending(folder)
    if pending is None:
        return []
    pending.commit()
    return pending.entries


def read_pending(folder: Path, max_candidates: Optional[int] = None) -> Optional[Pending]:
    """The log entries of `folder` added since the offset in ``.ideamap-seen``, or None when there are none to look at.

    Runs on every prompt (the plugin hook), so it must never fail: a missing folder or log gives
    None, unreadable or corrupt lines are skipped, and a log that shrank is read from the top.
    The folder may come from a cloned repository, so neither file is read or written through a
    symlink: a log that is one (or is not a regular file) has no entries, a seen file that is one
    counts as missing and is then replaced by a real file (`safeio`). A seen file that is a
    directory can never be replaced, so its offset could not be stored and the same entries would
    be reported on every prompt: such a folder is skipped.

    It also never reads more than `MAX_READ_BYTES` of the log per call, from the stored offset on,
    so that a planted multi-gigabyte log costs a bounded time and memory on every prompt. The
    read is cut after its last complete line and the offset only moves that far, so a big log is
    worked off over successive calls. A window with no line end at all (one line longer than the
    window) is skipped whole: the offset moves to the end of the window, nothing from it is
    reported, and the call after that goes on from there, so the log can never stall on it.
    A line longer than `MAX_LINE_BYTES` is dropped without being parsed. With `max_candidates`, at most
    that many lines that look like entries are examined; the log is consumed up to that point only.
    """
    folder = Path(folder)
    log_path, seen_path = folder / LOG_NAME, folder / SEEN_NAME
    if _is_directory(seen_path):
        return None
    try:
        with os.fdopen(safeio.open_regular(log_path, os.O_RDONLY), "rb") as log:
            size = os.fstat(log.fileno()).st_size
            stored = _read_offset(seen_path)
            offset = _usable_offset(stored, size)
            log.seek(offset)
            data = log.read(min(size - offset, MAX_READ_BYTES))
    except OSError:  # missing, a symlink, a pipe, unreadable
        return None
    read_bytes = len(data)
    consumed = data.rfind(b"\n") + 1  # a line still being written is picked up next time
    if consumed == 0 and read_bytes >= MAX_READ_BYTES:  # no line end in a whole window: skip it
        consumed, data = read_bytes, b""
    data = data[:consumed]
    entries, candidates = [], 0
    for match in _CANDIDATE_RE.finditer(data):
        if max_candidates is not None and candidates >= max_candidates:
            consumed = match.start()  # the budget is used up: this line and the rest wait for the next call
            break
        candidates += 1
        if match.end() - match.start() > MAX_LINE_BYTES:
            continue
        entry = _parse_entry(match.group())
        if entry is not None:
            entries.append(entry)
    return Pending(entries, seen_path, stored, offset + consumed, read_bytes, candidates)


def has_unread(folder: Path) -> bool:
    """Whether the log of `folder` has bytes past the stored offset, from the sizes alone (nothing is read or parsed)."""
    folder = Path(folder)
    seen_path = folder / SEEN_NAME
    if _is_directory(seen_path):
        return False
    try:
        with os.fdopen(safeio.open_regular(folder / LOG_NAME, os.O_RDONLY), "rb") as log:
            size = os.fstat(log.fileno()).st_size
    except OSError:
        return False
    return size > _usable_offset(_read_offset(seen_path), size)


def _usable_offset(stored: Optional[int], size: int) -> int:
    return stored if stored is not None and 0 <= stored <= size else 0  # beyond the end: the log was replaced


def _is_directory(path: Path) -> bool:
    try:
        return stat.S_ISDIR(os.lstat(str(path)).st_mode)
    except OSError:
        return False


def _read_offset(seen_path: Path) -> Optional[int]:
    try:
        raw = safeio.read_regular(seen_path, MAX_OFFSET_BYTES + 1)
        return int(raw.decode("utf-8").strip()) if len(raw) <= MAX_OFFSET_BYTES else None
    except (OSError, ValueError):  # missing, a symlink, unreadable, not a number
        return None


def _short_number(convert):
    """A ``parse_int`` / ``parse_float`` hook for json: a literal longer than `MAX_NUMBER_CHARS` is refused unconverted.

    Python before 3.11 needs quadratic time to turn a number of a million digits into an int; the line
    length limit already keeps that out, this makes sure of it where the number is read.
    """
    def parse(literal: str):
        if len(literal) > MAX_NUMBER_CHARS:
            raise ValueError("number too long")
        return convert(literal)

    return parse


_parse_int, _parse_float = _short_number(int), _short_number(float)


def _parse_entry(raw: bytes) -> Optional[dict]:
    """The log entry in one line, or None when the line is not a well-formed entry.

    The action and id end up in text that Claude reads, so anything but one of `ACTIONS` and a
    valid node id (no newlines, no path separators, at most `MAX_ID_LEN` characters) is treated as
    corrupt: a planted log can otherwise print readable sentences as hyphenated "ids". A line over
    `MAX_LINE_BYTES` (not counting its line end) is dropped before anything looks at it, and nothing
    the JSON parser raises on a line gets further than this function: the line is dropped.
    """
    if len(raw) - raw.endswith(b"\n") > MAX_LINE_BYTES:
        return None
    if b'"action"' not in raw or b'"id"' not in raw:  # junk, rejected without the cost of parsing it
        return None
    try:
        entry = json.loads(raw.decode("utf-8"), parse_int=_parse_int, parse_float=_parse_float)
    except Exception:  # not valid JSON, not UTF-8, nested too deep, a number too long, ...: just a bad line
        return None
    if not isinstance(entry, dict):
        return None
    action, node_id = entry.get("action"), entry.get("id")
    if not (action in ACTIONS and isinstance(node_id, str) and len(node_id) <= MAX_ID_LEN and SLUG_RE.match(node_id)):
        return None
    return entry


def printable_text(text: str) -> str:
    """`text` as one line of plain text: anything but a printable character becomes an escape.

    Text that comes from the disk (a folder or file name) ends up in front of Claude, and a name can
    hold line breaks and instructions. Line breaks, other control characters and the Unicode line and
    paragraph separators are not printable, so ``\\n`` and the like replace them.
    """
    return "".join(c if c.isprintable() else c.encode("unicode_escape").decode("ascii") for c in text)


def printable_path(path: Path) -> str:
    """`path` as one line of plain text (see `printable_text`)."""
    return printable_text(str(path))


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
