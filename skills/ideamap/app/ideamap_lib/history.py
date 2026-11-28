"""The dated History of an idea: ``<folder>/history/<id>.md``, one line per entry, written only by the ``log`` command.

An entry is ``- YYYY-MM-DD HH:MM · <commit or "no commit"> · <text>``. The Work log in the idea file is Claude's short
rolling summary; this is the record of what was done and when, with the git commit the project was at.

The folder can come from somebody else's repository, so the same rules hold as for the ``.ideamap-*`` files: the
``history`` folder must be a real directory (a symlink there is refused, never followed), the entry file is opened
only through `safeio` (regular files only, never through a symlink, a named pipe is refused without waiting), a file
never grows past `MAX_BYTES` and reading never takes more than that from its end. Entry text is cut to `MAX_ENTRY`
characters and made one printable line (`activity.printable_text`); the separator is taken out of it, so every line
splits into its three parts. Nothing here reaches the prompt hook, and the branch card only gets the number of
entries and the time of the latest one (`summary`).

`git_commit` asks git which commit the project is at with read-only commands and every setting that could make git
run a program from the repository's own config turned off (see `_run_git`); whatever goes wrong, it gives ``""``.
"""
import errno
import os
import re
import stat
import subprocess
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from ideamap_lib import safeio
from ideamap_lib.activity import printable_path, printable_text
from ideamap_lib.nodes import SLUG_RE

HISTORY_DIR = "history"
MAX_BYTES = 200 * 1024  # per file: an append that would pass it is refused; a read takes at most this from the end
MAX_ENTRY = 300  # characters of entry text, after it was made printable
MAX_ID_LEN = 64
MAX_SUBJECT = 80  # characters of a commit subject, after it was made printable
MAX_COMMIT = 160  # characters of the commit part of a line (a hash, a subject, a note), after cleaning
MAX_LINE = 1024  # a longer line in the file is not an entry (an entry written here is under 500 characters)
SEPARATOR = " · "
NO_COMMIT = "no commit"
DIRTY = " (uncommitted changes)"
ELLIPSIS = "…"
TIME_FORMAT = "%Y-%m-%d %H:%M"
GIT_TIMEOUT = 3  # seconds, per git command
_LINE_RE = re.compile(
    r"\A- ([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2})" + SEPARATOR + r"(.+?)" + SEPARATOR + r"(.*)\Z"
)
_HASH_RE = re.compile(r"\A[0-9a-f]{4,64}\Z")
# where git would look for the repository instead of the folder it is given: the caller's own git context
_GIT_LOCATION_VARS = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY")


class HistoryError(ValueError):
    """An entry that cannot be written: invalid id, empty text, unsafe history path, or a full file."""


def _valid_id(node_id: str) -> bool:
    return isinstance(node_id, str) and len(node_id) <= MAX_ID_LEN and bool(SLUG_RE.match(node_id))


def clean(text: str, limit: int) -> str:
    """`text` as one printable line of at most `limit` characters, without the separator.

    Blanks at the ends go first, then everything that is not printable becomes an escape (``\\n``, ``\\x1b``,
    ``\\u202e``: `printable_text`), every `SEPARATOR` becomes `` - `` and a text that is still too long is cut with an
    ellipsis. Only the first `limit` characters are ever looked at, so a huge text costs little.
    """
    text = printable_text(text.strip()[:limit + 1])
    while SEPARATOR in text:  # one pass can leave a new one behind (" · · " -> " - · ")
        text = text.replace(SEPARATOR, " - ")
    text = text.strip()
    if len(text) > limit:
        text = text[:limit - 1].rstrip() + ELLIPSIS
    return text


def _history_dir(folder, create: bool) -> Path:
    """``<folder>/history``, which must be a real directory; made when missing and `create`. Raises `HistoryError`."""
    path = Path(folder) / HISTORY_DIR
    try:
        try:
            mode = os.lstat(str(path)).st_mode
        except FileNotFoundError:
            if not create:
                raise HistoryError("no history yet") from None
            try:
                os.mkdir(str(path))
            except FileExistsError:  # made in between: look at what it is
                pass
            mode = os.lstat(str(path)).st_mode
    except OSError as e:  # the folder is missing or not a folder, no permission, ...
        raise HistoryError("cannot use %s (%s)" % (printable_path(path), _reason(e))) from None
    if not stat.S_ISDIR(mode):  # lstat: a symlink to a folder is not one
        raise HistoryError("%s is not a real folder (a symlink or a file); history is not written there"
                           % printable_path(path))
    return path


def append_entry(folder, node_id: str, text: str, now: Optional[datetime] = None, commit: Optional[str] = None) -> str:
    """Append one entry to ``<folder>/history/<node_id>.md`` and return its line (without the line end).

    `now` is the entry's time (default: the local time now); `commit` is what the commit part says, where ``None``
    means "ask `git_commit`" and an empty text means `NO_COMMIT`. Raises `HistoryError` for an invalid id, a text that
    is empty once cleaned, a ``history`` that is not a real folder, an entry file that is a symlink or not a regular
    file, or an entry that would make the file larger than `MAX_BYTES`.
    """
    if not _valid_id(node_id):
        raise HistoryError("not an idea id (use a-z, 0-9 and '-', at most %d characters)" % MAX_ID_LEN)
    entry = clean(text, MAX_ENTRY)
    if not entry:
        raise HistoryError("the entry is empty")
    if commit is None:
        commit = git_commit(folder)
    when = (now or datetime.now()).strftime(TIME_FORMAT)
    line = "- " + SEPARATOR.join((when, clean(commit, MAX_COMMIT) or NO_COMMIT, entry))
    data = (line + "\n").encode("utf-8")
    path = _history_dir(folder, create=True) / (node_id + ".md")
    try:
        fd = safeio.open_regular(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT)
        with os.fdopen(fd, "ab") as f:
            if os.fstat(fd).st_size + len(data) > MAX_BYTES:
                raise HistoryError("%s is full (%d KiB); nothing was written"
                                   % (printable_path(path), MAX_BYTES // 1024))
            f.write(data)
    except OSError as e:  # UnsafeFileError (a symlink, a pipe, a folder), a full disk, ...
        raise HistoryError("cannot write %s (%s)" % (printable_path(path), _reason(e))) from None
    return line


def _reason(error: OSError) -> str:
    if isinstance(error, safeio.UnsafeFileError):
        return "not a regular file"
    return errno.errorcode.get(error.errno, type(error).__name__) if error.errno else type(error).__name__


def read_entries(folder, node_id: str, limit: int = 100) -> Tuple[List[Dict[str, str]], int]:
    """``(the last `limit` entries, newest first, the number of entries)`` of an idea's history.

    Each entry is ``{"time", "commit", "text"}``, with ``""`` as the commit of a `NO_COMMIT` line and both texts
    cleaned again (the file may have been written by hand). Lines that are not entries are skipped. At most
    `MAX_BYTES` are read, from the end of the file, so a planted huge file costs a bounded time; the count is then of
    the entries in that part. An invalid id, a missing or unsafe ``history`` folder or entry file gives ``([], 0)``.
    """
    if not _valid_id(node_id):
        return [], 0
    try:
        path = _history_dir(folder, create=False) / (node_id + ".md")
        data = _read_tail(path)
    except (HistoryError, OSError):
        return [], 0
    entries = [e for e in map(_parse_line, data.decode("utf-8", "replace").split("\n")) if e is not None]
    entries.reverse()
    return entries[:max(limit, 0)], len(entries)


def _read_tail(path: Path) -> bytes:
    """The last `MAX_BYTES` of the regular file at `path`, from the first line that starts in them."""
    fd = safeio.open_regular(path, os.O_RDONLY)
    try:
        size = os.fstat(fd).st_size
        start = max(size - MAX_BYTES, 0)
        os.lseek(fd, start, os.SEEK_SET)
        chunks = []  # type: List[bytes]
        left = size - start
        while left > 0:
            chunk = os.read(fd, left)
            if not chunk:
                break
            chunks.append(chunk)
            left -= len(chunk)
    finally:
        os.close(fd)
    data = b"".join(chunks)
    if start > 0:  # the first line is cut: it is not an entry
        data = data[data.find(b"\n") + 1:] if b"\n" in data else b""
    return data


def _parse_line(line: str) -> Optional[Dict[str, str]]:
    if line.endswith("\r"):
        line = line[:-1]
    if len(line) > MAX_LINE:
        return None
    match = _LINE_RE.match(line)
    if match is None:
        return None
    when, commit, text = match.groups()
    try:
        datetime.strptime(when, TIME_FORMAT)
    except ValueError:  # 2026-13-01, 24:00, ...
        return None
    commit = clean(commit, MAX_COMMIT)
    return {"time": when, "commit": "" if commit == NO_COMMIT else commit, "text": clean(text, MAX_ENTRY)}


def summary(folder, node_id: str) -> Optional[Tuple[int, str]]:
    """``(number of entries, time of the latest)`` for the branch card, or None when there are none. Never raises."""
    try:
        entries, total = read_entries(folder, node_id, limit=1)
    except Exception:  # the card goes on without it
        return None
    return (total, entries[0]["time"]) if entries else None


def _run_git(folder: str, *command: str) -> Optional[Tuple[int, str]]:
    """``(exit status, stdout)`` of one read-only git command run in `folder`, or None when it cannot be run.

    The repository may be somebody else's, and its ``.git/config`` can name programs for git to run. None of these
    commands start one: ``core.fsmonitor`` is off, no optional locks are taken (so the index is never written and no
    hook runs for it), no pager, no prompt (``GIT_TERMINAL_PROMPT=0``, stdin from the null device), `log` is told not
    to check signatures (``gpg.program``), and `git_commit` runs `status` only when the repository's own config
    defines no filter driver (`_repo_defines_filters`). No shell; `GIT_TIMEOUT` seconds at most; stdout must be UTF-8.
    """
    env = {k: v for k, v in os.environ.items() if k not in _GIT_LOCATION_VARS}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_PAGER="cat", PAGER="cat", GIT_OPTIONAL_LOCKS="0")
    args = [
        "git", "--no-pager", "-C", folder,
        "-c", "core.fsmonitor=false",
        "-c", "log.showSignature=false",
        "-c", "i18n.logOutputEncoding=UTF-8",
        "--no-optional-locks",
    ] + list(command)
    try:
        done = subprocess.run(
            args, timeout=GIT_TIMEOUT, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=env,
        )
        return done.returncode, done.stdout.decode("utf-8")
    except Exception:  # git missing, a timeout, not UTF-8, ...
        return None


def _git(folder: str, *command: str) -> Optional[str]:
    """The stdout of `_run_git` when the command succeeded, else None."""
    result = _run_git(folder, *command)
    return result[1] if result is not None and result[0] == 0 else None


def _repo_defines_filters(folder: str) -> bool:
    """Does the repository's own config (local or worktree, with what it includes) define a filter driver?

    `git status` runs the clean filter of a tracked file whose stat data changed, and ``.git/info/attributes`` can
    attach any driver to any file, so with a driver in the repository's config status could run its program. A
    driver in the user's own (global or system) config is the user's choice (git-lfs, for one) and is fine. When
    the answer is not known (an old git without ``--show-scope``, an unreadable config), it is yes.
    """
    result = _run_git(folder, "config", "--show-scope", "--get-regexp", r"^filter\.")
    if result is None or result[0] not in (0, 1):  # 1: no such key anywhere
        return True
    return any(line.split("\t", 1)[0] in ("local", "worktree") for line in result[1].splitlines())


def git_commit(folder) -> str:
    """``<short hash> "<subject>"`` of the commit `folder` is at, plus `DIRTY` when tracked files have changes.

    ``""`` when git is missing, the folder is in no repository (or one git refuses: ``safe.directory``), the
    repository has no commit, or anything else fails. The subject is cleaned (one printable line, no separator) and
    cut to `MAX_SUBJECT` characters. The changes are looked for only when that cannot run a program of the
    repository's (`_repo_defines_filters`); otherwise the note is left out.
    """
    try:
        where = os.path.abspath(os.fspath(folder))  # never starts with "-"
    except Exception:
        return ""
    head = _git(where, "rev-parse", "--short", "HEAD")
    if head is None or not _HASH_RE.match(head.strip()):
        return ""
    subject = _git(where, "log", "-1", "--no-show-signature", "--format=%s")
    if subject is None:
        return ""
    text = '%s "%s"' % (head.strip(), clean(subject, MAX_SUBJECT))
    if not _repo_defines_filters(where):
        status = _git(where, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all")
        if status:
            text += DIRTY
    return text
