"""State that belongs to one user on one machine: the focus of a brainstorm and what a session was told.

The files live outside every project (a cloned repository must never be able to plant a focus), in
``$IDEAMAP_STATE_DIR`` (an absolute path), else ``$XDG_STATE_HOME/ideamap`` (an absolute path), else
``~/.local/state/ideamap`` (``%LOCALAPPDATA%\\ideamap`` on Windows)::

    focus/<folder_key>.json       {"folder": <realpath>, "id": <slug>, "set_at": <epoch>}
    sessions/<sha256 of the session id>.json    {"first_seen": <epoch or null>, "told": {<folder_key>: <slug>}}

The prompt hook reads these on every prompt, so everything here is built to be quiet and cheap:

* Bad state never raises (`write_focus` raises ValueError for an id that is no slug, which is the caller's bug).
  A state folder (the base, ``focus/`` or ``sessions/``) that is a symlink, is not a directory, belongs to
  somebody else, or can be written to by its group or by others (where ``os.getuid`` exists; Windows has no
  such modes) is "unavailable": reads find nothing, writes report ``False``, and the feature does nothing.
  A pre-existing folder is never chmodded. Every folder made here, parents included, is ``0o700`` whatever
  the umask, and files are ``0o600``. A file that its reader does not own is ignored.
* Every file is read with `safeio.read_regular_owned` and written with `safeio.write_atomically`, so a symlink or
  a pipe planted at a file name is neither followed nor waited for (a write replaces the link itself).
* Files are tiny and bounded (`MAX_BYTES`), and whatever is read is validated field by field: ids must be
  slugs of at most `MAX_ID_LEN` characters, numbers finite, the stored folder must be the folder asked
  about. A file that fails any check counts as missing.
* `prune_sessions` removes only files named like the ones `write_session` makes (64 lowercase hex characters
  and ``.json``), through a descriptor of the folder where the system has them.
* Only the standard modules ``os``, ``json``, ``hashlib``, ``stat``, ``time``, ``pathlib`` and ``typing`` (and
  ``re``, which `nodes` has loaded anyway) are imported, besides ideamap's own `safeio` and `nodes` (and `activity`,
  for `unavailable_message` only, when it is called), and nothing at import time touches the disk.

What this does not do, as `safeio` says of its own files: only the last component of the state folder's path
is looked at, and there is a gap between that look and the use of a folder. Somebody who can write to the
folder holding the state folder (``~/.local/state``) could swap the state folder, or ``focus/``, for a symlink in
that gap, and a write would then create its new file (named by a hash, mode ``0o600``) in the folder the link
points to; nothing that exists there is read, changed or removed by it. A prune keeps clear of that too where
folder descriptors exist (the folder is opened without following a link and re-checked on the descriptor), and
otherwise can only remove files whose names are session file names. A foreign-writable folder is refused outright.

`told` keeps at most `MAX_TOLD` entries (the most recently added ones: a writer that wants an entry to count
as the newest removes it and adds it again) so that a session file always fits in `MAX_BYTES`.
"""
import hashlib
import json
import os
import re
import stat
import time
from pathlib import Path
from typing import Dict, Optional

from ideamap_lib import safeio
from ideamap_lib.nodes import SLUG_RE

MAX_BYTES = 4096  # a focus or session file is at most this big; a bigger one is not read
MAX_ID_LEN = 64  # an idea id is at most this long (ideamap's own are at most 48)
MAX_TOLD = 24  # entries in a session's `told`: 24 of the longest kind (135 bytes each) fit in MAX_BYTES
NO_SESSION = "nosession"  # what sessions without an id are filed under, so that `told` is then shared

_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,100}\Z")
_HEX64_RE = re.compile(r"^[0-9a-f]{64}\Z")
_INF = float("inf")

_SESSION_FILE_RE = re.compile(r"^[0-9a-f]{64}\.json\Z")  # what `write_session` names its files
_FOREIGN_WRITE = stat.S_IWGRP | stat.S_IWOTH  # 0o022

_OK, _MISSING, _UNSAFE = "ok", "missing", "unsafe"

# prune through a descriptor of the folder (nothing is followed or looked up by path again) where the system can
_FD_PRUNE = (
    os.scandir in os.supports_fd
    and os.unlink in os.supports_dir_fd
    and hasattr(os, "O_DIRECTORY")
    and hasattr(os, "O_NOFOLLOW")
)


def _base() -> Optional[Path]:
    """Where the state folder should be, or None when no absolute location can be found."""
    explicit = os.environ.get("IDEAMAP_STATE_DIR")
    if explicit and os.path.isabs(explicit):
        return Path(explicit)
    xdg = os.environ.get("XDG_STATE_HOME")
    if xdg and os.path.isabs(xdg):
        return Path(xdg) / "ideamap"
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA")
        return Path(local) / "ideamap" if local and os.path.isabs(local) else None
    home = os.path.expanduser("~")  # stays "~" when there is no home folder
    return Path(home) / ".local" / "state" / "ideamap" if os.path.isabs(home) else None


def unavailable_message(failed: str) -> str:
    """The error for `failed` (``"cannot store the focus"``) when the state folder cannot be used: where the folder
    is (escaped to one printable line) and what it must be. Used by the `focus` command and the focus API."""
    from ideamap_lib.activity import printable_path  # only on this error path: the hook never needs it from here

    base = _base()
    if base is None:
        return "%s: there is no state folder (set IDEAMAP_STATE_DIR to an absolute path)" % failed
    return "%s: the state folder %s is unavailable; it must be a folder you own that only you can write to (chmod 700)" % (
        failed, printable_path(base))


def _mine(uid: int) -> bool:
    """Is `uid` the current user? Always true where there are no owners to compare (Windows)."""
    getuid = getattr(os, "getuid", None)
    return getuid is None or uid == getuid()


def _acceptable(info: os.stat_result) -> bool:
    """Can a folder with this ``stat`` result hold the state: a real directory, the current user's, that neither
    group nor others can write to (a symlink is no directory under ``lstat``/``O_NOFOLLOW``)? The mode is only
    judged where ``os.getuid`` exists: Windows reports ``0o777`` for every folder."""
    if not stat.S_ISDIR(info.st_mode) or not _mine(info.st_uid):
        return False
    return not hasattr(os, "getuid") or not info.st_mode & _FOREIGN_WRITE


def _check(path: Path) -> str:
    """`_OK` for a folder that is `_acceptable`, `_MISSING` when there is nothing, else `_UNSAFE`."""
    try:
        info = os.lstat(str(path))
    except FileNotFoundError:
        return _MISSING
    except OSError:
        return _UNSAFE
    return _OK if _acceptable(info) else _UNSAFE


def _make_private_dirs(path: Path) -> None:
    """Make `path` and the folders missing above it, each with mode ``0o700`` (``os.makedirs`` would give the
    parents the default mode, ``0o777`` less the umask). A folder that exists is left alone, whatever it is:
    `_check` judges the last one. Raises OSError as ``os.mkdir`` does (a link that leads nowhere, a file in the way)."""
    missing = []
    current = path
    while not os.path.lexists(str(current)):
        missing.append(current)
        if current.parent == current:
            break
        current = current.parent
    for folder in reversed(missing):
        try:
            os.mkdir(str(folder), 0o700)
        except FileExistsError:  # made by somebody else meanwhile; `_check` decides whether it will do
            pass


def state_dir(create: bool = False) -> Optional[Path]:
    """The state folder, or None when it is unavailable (see the module docstring) or, without `create`, missing.

    With `create` a missing folder is made with mode ``0o700``. A folder that exists is used as it is.
    """
    base = _base()
    if base is None:
        return None
    if create:
        try:
            _make_private_dirs(base)
        except OSError:
            return None
    return base if _check(base) == _OK else None


def _subdir(name: str, create: bool) -> Optional[Path]:
    """``<state folder>/<name>``, checked like the state folder itself; made ``0o700`` first when `create`."""
    base = state_dir(create)
    if base is None:
        return None
    path = base / name
    if create:
        try:
            os.mkdir(str(path), 0o700)
        except FileExistsError:
            pass
        except OSError:
            return None
    return path if _check(path) == _OK else None


def _resolve(folder) -> str:
    return os.path.realpath(os.fspath(folder))


def _key(real: str) -> str:
    return hashlib.sha256(real.encode("utf-8", "surrogateescape")).hexdigest()


def folder_key(folder: Path) -> str:
    """Hex SHA-256 of the real path of `folder`: every spelling of one folder (relative, symlink, ...) has one key."""
    return _key(_resolve(folder))


def _valid_id(value) -> bool:
    return isinstance(value, str) and len(value) <= MAX_ID_LEN and SLUG_RE.match(value) is not None


def _number(value) -> Optional[float]:
    """`value` as a finite float, or None (no bool, NaN, infinity, or integer too big for a float)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if -_INF < number < _INF else None


def _read_object(path: Path) -> Optional[dict]:
    """The JSON object in the file at `path`, or None (missing, a symlink, somebody else's, too big, not UTF-8, ...)."""
    try:
        raw, owner = safeio.read_regular_owned(path, MAX_BYTES + 1)
    except OSError:  # missing, a symlink or other non-regular file, unreadable
        return None
    if len(raw) > MAX_BYTES or not _mine(owner):  # a file that somebody else made is not ours to believe
        return None
    try:
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):  # includes UnicodeDecodeError and JSONDecodeError
        return None
    return data if isinstance(data, dict) else None


def _write_object(path: Path, data: dict) -> bool:
    """Write `data` as compact JSON in one step, never through a symlink; False if it does not fit or fails."""
    raw = json.dumps(data, separators=(",", ":")).encode("utf-8")
    if len(raw) > MAX_BYTES:
        return False
    try:
        safeio.write_atomically(path, raw, 0o600)
    except OSError:
        return False
    return True


def read_focus(folder: Path) -> Optional[dict]:
    """``{"id": <slug>, "set_at": <float>}`` of `folder`'s focus, or None (none, invalid, no state). Never raises."""
    try:
        real = _resolve(folder)
        directory = _subdir("focus", False)
        if directory is None:
            return None
        data = _read_object(directory / (_key(real) + ".json"))
    except (OSError, ValueError):  # a folder argument that cannot be resolved
        return None
    if data is None or data.get("folder") != real or not _valid_id(data.get("id")):
        return None
    set_at = _number(data.get("set_at"))
    if set_at is None:
        return None
    return {"id": data["id"], "set_at": set_at}


def write_focus(folder: Path, node_id: str) -> bool:
    """Store `node_id` as the focus for `folder`. False when the state is unavailable or cannot be written.

    Raises ValueError for an id that is not a slug of at most `MAX_ID_LEN` characters: callers check it first.
    """
    if not _valid_id(node_id):
        raise ValueError("not an idea id")
    try:
        real = _resolve(folder)
        name = _key(real) + ".json"
        directory = _subdir("focus", True)
    except (OSError, ValueError):  # a folder argument that cannot be resolved or encoded
        return False
    if directory is None:
        return False
    return _write_object(directory / name, {"folder": real, "id": node_id, "set_at": time.time()})


def clear_focus(folder: Path) -> bool:
    """Remove the focus of `folder`. True when none is left afterwards, also when the state folder does not exist yet.

    False when the state folder exists but is unusable (a symlink, somebody else's, not a folder) or
    the file cannot be removed. A symlink planted at the file name is removed as the link only.
    """
    try:
        base = _base()
        if base is None:
            return True  # no place for a state folder: there is nothing to clear
        for part in (base, base / "focus"):
            status = _check(part)
            if status == _MISSING:
                return True
            if status != _OK:
                return False
        try:
            os.unlink(str(base / "focus" / (folder_key(folder) + ".json")))
        except FileNotFoundError:
            pass
        return True
    except (OSError, ValueError):
        return False


def session_id() -> Optional[str]:
    """This session's id (``CLAUDE_CODE_SESSION_ID``), or None if missing or not 1-100 of ``A-Za-z0-9_-``."""
    value = os.environ.get("CLAUDE_CODE_SESSION_ID")
    if value is not None and _SESSION_ID_RE.match(value):
        return value
    return None


def _session_path(directory: Path, sid: Optional[str]) -> Path:
    name = hashlib.sha256((sid or NO_SESSION).encode("utf-8", "surrogateescape")).hexdigest()
    return directory / (name + ".json")


def _told(value) -> Dict[str, str]:
    """The valid entries of a `told` object: 64 lowercase hex characters (a folder key) to an idea id."""
    if not isinstance(value, dict):
        return {}
    return {k: v for k, v in value.items() if isinstance(k, str) and _HEX64_RE.match(k) and _valid_id(v)}


def read_session(sid: Optional[str]) -> dict:
    """``{"first_seen": float or None, "told": {folder key: idea id}}``; defaults when missing, invalid, no state."""
    data = None
    try:
        directory = _subdir("sessions", False)
        if directory is not None:
            data = _read_object(_session_path(directory, sid))
    except (OSError, ValueError):
        data = None
    if data is None:
        return {"first_seen": None, "told": {}}
    return {"first_seen": _number(data.get("first_seen")), "told": _told(data.get("told"))}


def write_session(sid: Optional[str], data: dict) -> bool:
    """Store a session record, rebuilt from the valid fields of `data` only (the last `MAX_TOLD` `told` entries).

    False when the state is unavailable or cannot be written.
    """
    if not isinstance(data, dict):
        data = {}
    first_seen = _number(data.get("first_seen"))
    told = _told(data.get("told"))
    if len(told) > MAX_TOLD:
        told = dict(list(told.items())[-MAX_TOLD:])
    try:
        directory = _subdir("sessions", True)
        path = _session_path(directory, sid) if directory is not None else None
    except (OSError, ValueError):
        return False
    if path is None:
        return False
    return _write_object(path, {"first_seen": first_seen, "told": told})


def _prune_entries(entries, cutoff: float, max_unlinks: int, unlink) -> None:
    """Call `unlink(name)` for up to `max_unlinks` of the `entries` that are session files (see `_SESSION_FILE_RE`),
    regular files (never a link, folder or pipe), and older than `cutoff`. A failed removal counts too."""
    attempts = 0
    for entry in entries:
        if attempts >= max_unlinks:
            break
        try:
            if (
                not _SESSION_FILE_RE.match(entry.name)
                or not entry.is_file(follow_symlinks=False)
                or entry.stat(follow_symlinks=False).st_mtime >= cutoff
            ):
                continue
            attempts += 1
            unlink(entry.name)
        except OSError:
            continue


def _prune_by_descriptor(directory: Path, cutoff: float, max_unlinks: int) -> None:
    """`_prune_entries` on a folder opened without following a link and judged again through its descriptor, so the
    folder that was checked is the one that is listed and unlinked in, whatever happens to its name meanwhile."""
    fd = os.open(str(directory), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if not _acceptable(os.fstat(fd)):
            return
        with os.scandir(fd) as entries:
            _prune_entries(entries, cutoff, max_unlinks, lambda name: os.unlink(name, dir_fd=fd))
    finally:
        os.close(fd)


def prune_sessions(max_age: float = 14 * 86400, max_unlinks: int = 20) -> None:
    """Remove up to `max_unlinks` session files not modified for `max_age` seconds. Never raises, never follows links.

    Only files named like `write_session`'s (64 lowercase hex characters and ``.json``) are candidates, and only
    regular ones (a link, a folder or a pipe in the way stays): whatever else is in the folder is not ours.
    A failed removal counts against `max_unlinks` too, so the work of one call is bounded.
    """
    try:
        directory = _subdir("sessions", False)
        if directory is None:
            return
        cutoff = time.time() - max_age
        if _FD_PRUNE:
            _prune_by_descriptor(directory, cutoff, max_unlinks)
        else:
            with os.scandir(str(directory)) as entries:
                _prune_entries(entries, cutoff, max_unlinks, lambda name: os.unlink(os.path.join(str(directory), name)))
    except (OSError, ValueError):
        return
