"""The dated History of an idea: ``<folder>/history/<id>.md``, one line per entry, written only by the ``log`` command.

An entry is ``- YYYY-MM-DD HH:MM · <commit or "no commit"> · <text>``. The Work log in the idea file is Claude's short
rolling summary; this is the record of what was done and when, with the git commit the project was at.

The folder can come from somebody else's repository, so the same rules hold as for the ``.ideamap-*`` files: the
``history`` folder must be a real directory (a symlink there is refused, never followed), the entry file is opened
only through `safeio` (regular files only, never through a symlink, a named pipe is refused without waiting; the write
path also refuses a file with other hard links), an append that would take a file past `MAX_BYTES` is refused (there
is no lock: N appends racing near the cap can pass it by up to N - 1 entries) and reading never takes more than that
from its end. Entry text
is cut to `MAX_ENTRY` characters and made one printable line (`activity.printable_text`); the separator is taken out
of it, so every line splits into its three parts. Nothing here reaches the prompt hook, and the branch card only gets
the number of entries and the time of the latest one (`summary`).

`git_commit` asks git which commit the project is at with read-only commands and every setting that could make git
run a program from the repository's own config turned off (see `_run_git`); whatever goes wrong, it gives ``""``.
"""
import errno
import os
import re
import signal
import stat
import subprocess
import threading
import time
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
MAX_GIT_OUTPUT = 64 * 1024  # bytes of a git command's output that are kept; git is stopped when it prints more
OVERFLOW = -1000  # what `_run_git` gives as the exit status when git printed more (a signal gives only -1 to -64)
_NEW_SESSION = hasattr(os, "setsid") and hasattr(os, "killpg")  # git runs in a process group of its own, killed whole
_LINE_RE = re.compile(
    r"\A- ([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2})" + SEPARATOR + r"(.+?)" + SEPARATOR + r"(.*)\Z"
)
_HASH_RE = re.compile(r"\A[0-9a-f]{4,64}\Z")
# what git's environment gets on top of the caller's (see `_run_git`)
_GIT_ENV = {"GIT_TERMINAL_PROMPT": "0", "GIT_PAGER": "cat", "PAGER": "cat", "GIT_OPTIONAL_LOCKS": "0",
            "GIT_NO_LAZY_FETCH": "1"}
# the config keys that make a remote a promisor (git fetches missing objects from it on demand): `promisor`, or a
# `partialclonefilter` alone, on any remote; the partial-clone extension; the filter key of the first partial clones.
# `git config --get-regexp` matches them on the canonical name: section and key in lower case, whatever the spelling
_PROMISOR_KEYS = r"^(remote\..*\.(promisor|partialclonefilter)|extensions\.partialclone|core\.partialclonefilter)$"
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
    file or one with other hard links (it would write into whatever else that file is), or an entry that would make
    the file larger than `MAX_BYTES` (checked just before the write, without a lock: N concurrent appends can pass the
    cap by up to N - 1 entries).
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
            info = os.fstat(fd)
            if info.st_nlink > 1:  # an archive can hard-link it to an idea file, or to any other file
                raise HistoryError("%s has other hard links; history is not written there" % printable_path(path))
            if info.st_size + len(data) > MAX_BYTES:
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

    The repository may be somebody else's, and its ``.git/config`` can name programs for git to run. Here:
    ``core.fsmonitor`` is off; no optional locks are taken (the index is never written, so no hook runs for it);
    a missing object is never fetched from a promisor remote (which would run ``core.sshCommand`` or the remote's
    ``uploadpack``): ``GIT_NO_LAZY_FETCH=1`` covers git 2.44 and later, and for older git, which ignores it,
    `git_commit` runs no `log` or `status` in a repository whose config makes any remote a promisor
    (`_repo_is_promisor`); no pager; no prompt
    (``GIT_TERMINAL_PROMPT=0``, stdin from the null device); `log` is told not to check signatures (``gpg.program``);
    and `git_commit` runs `status` only when the repository's own config defines no filter driver
    (`_repo_defines_filters`). The caller's ``GIT_DIR`` and the like are dropped, so `folder` decides the repository.
    No shell. After `GIT_TIMEOUT` seconds git is killed with everything it started (its own process group, where
    the platform has them) and the result is None, whatever it printed before. At most `MAX_GIT_OUTPUT` bytes are
    kept: past that git is killed the same way and the status is `OVERFLOW`, with the first `MAX_GIT_OUTPUT` bytes.
    Bytes that are not UTF-8 become U+FFFD.
    """
    env = {k: v for k, v in os.environ.items() if k not in _GIT_LOCATION_VARS}
    env.update(_GIT_ENV)
    args = [
        "git", "--no-pager", "-C", folder,
        "-c", "core.fsmonitor=false",
        "-c", "log.showSignature=false",
        "-c", "i18n.logOutputEncoding=UTF-8",
        "--no-optional-locks",
    ] + list(command)
    try:
        proc = subprocess.Popen(
            args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env,
            start_new_session=_NEW_SESSION,
        )
    except Exception:  # git missing, ...
        return None
    deadline = time.monotonic() + GIT_TIMEOUT
    chunks = []  # type: List[bytes]
    reader = threading.Thread(target=_read_some, args=(proc.stdout, chunks), daemon=True)
    reader.start()
    reader.join(GIT_TIMEOUT)
    timed_out = reader.is_alive()  # looked at before the kill, after which the reader ends either way
    out = b"".join(chunks)
    if timed_out or len(out) > MAX_GIT_OUTPUT:
        _kill(proc, reader)
        if timed_out:
            return None
        return OVERFLOW, out[:MAX_GIT_OUTPUT].decode("utf-8", "replace")
    try:
        code = proc.wait(timeout=max(deadline - time.monotonic(), 0.01))
    except Exception:  # printed everything, then did not exit in time
        _kill(proc, reader)
        return None
    proc.stdout.close()
    return code, out.decode("utf-8", "replace")


def _read_some(stream, chunks: List[bytes]) -> None:
    """Read `stream` into `chunks` until its end or until more than `MAX_GIT_OUTPUT` bytes came. Never raises."""
    size = 0
    try:
        while size <= MAX_GIT_OUTPUT:
            chunk = stream.read1(65536)
            if not chunk:
                return
            chunks.append(chunk)
            size += len(chunk)
    except Exception:  # the pipe closed under it (`_kill`)
        pass


def _kill(proc: "subprocess.Popen[bytes]", reader: threading.Thread) -> None:
    """Kill git and whatever it started (a filter, an ssh), reap it and close its pipe. Never raises.

    The pipe is closed only once `reader` is done with it (closing it under a blocked read could wait for as long as
    something still holds its other end: a program git started, where there are no process groups to kill).
    """
    try:
        if _NEW_SESSION:
            os.killpg(proc.pid, signal.SIGKILL)
        else:
            proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=GIT_TIMEOUT)
    except Exception:
        pass
    reader.join(1.0)
    if not reader.is_alive():
        try:
            proc.stdout.close()
        except Exception:
            pass


def _git(folder: str, *command: str) -> Optional[str]:
    """The stdout of `_run_git` when the command succeeded, else None."""
    result = _run_git(folder, *command)
    return result[1] if result is not None and result[0] == 0 else None


def _repo_is_promisor(folder: str) -> bool:
    """Does the repository's config make a remote a promisor (`_PROMISOR_KEYS`)? True when unsure.

    In such a repository git fetches a missing object on demand, which runs the remote's programs; HEAD can name a
    commit that is not there. Any scope counts. A failure, a timeout or an output too long to read means "unsure".
    """
    result = _run_git(folder, "config", "--get-regexp", _PROMISOR_KEYS)
    if result is None or result[0] not in (0, 1):  # 1: no such key anywhere
        return True
    return bool(result[1].strip())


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
    repository has no commit, `log` fails or times out, or anything else fails. The subject is read only up to
    `MAX_GIT_OUTPUT` bytes (so a huge one is never held whole), cleaned (one printable line, no separator) and cut to
    `MAX_SUBJECT` characters. A `status` that fails or times out adds no note. In a repository with a
    promisor remote (`_repo_is_promisor`) only the hash is given: `log` and `status` could fetch from it. The changes
    are looked for only when that cannot run a program of the repository's (`_repo_defines_filters`); otherwise the
    note is left out.
    """
    try:
        where = os.path.abspath(os.fspath(folder))  # never starts with "-"
    except Exception:
        return ""
    head = _git(where, "rev-parse", "--short", "HEAD")
    if head is None or not _HASH_RE.match(head.strip()):
        return ""
    if _repo_is_promisor(where):
        return head.strip()
    # a subject longer than MAX_GIT_OUTPUT is cut there (OVERFLOW), which is fine: only its start is wanted. A log that
    # fails or times out (None) gives no subject, never an empty one: then the whole answer is ""
    found = _run_git(where, "log", "-1", "--no-show-signature", "--format=%s")
    if found is None or found[0] not in (0, OVERFLOW):
        return ""
    subject = found[1]
    text = '%s "%s"' % (head.strip(), clean(subject, MAX_SUBJECT))
    if not _repo_defines_filters(where):
        status = _run_git(where, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all")
        if status is not None and status[0] in (0, OVERFLOW) and status[1].strip():  # OVERFLOW: many changes
            text += DIRTY
    return text
