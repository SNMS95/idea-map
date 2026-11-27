"""State that belongs to one user on one machine: the focus of a brainstorm and what a session was told.

The files live outside every project (a cloned repository must never be able to plant a focus), in
``$IDEAMAP_STATE_DIR`` (an absolute path), else ``$XDG_STATE_HOME/ideamap`` (an absolute path), else
``~/.local/state/ideamap`` (``%LOCALAPPDATA%\\ideamap`` on Windows)::

    focus/<folder_key>.json       {"folder": <realpath>, "id": <slug>, "set_at": <epoch>}
    sessions/<sha256 of the session id>.json    {"first_seen": <epoch or null>, "told": {<folder_key>: <slug>}}

The prompt hook reads these on every prompt, so everything here is built to be quiet and cheap:

* Bad state never raises (`write_focus` raises ValueError for an id that is no slug, which is the caller's bug).
  A state folder that is a symlink, is not a directory, or belongs to somebody else (where ``os.getuid``
  exists) is "unavailable": reads find nothing, writes report ``False``, and the feature does nothing.
  A pre-existing folder is never chmodded; new ones are made ``0o700``, files ``0o600``.
* Every file is read with `safeio.read_regular` and written with `safeio.write_atomically`, so a symlink or
  a pipe planted at a file name is neither followed nor waited for (a write replaces the link itself).
* Files are tiny and bounded (`MAX_BYTES`), and whatever is read is validated field by field: ids must be
  slugs of at most `MAX_ID_LEN` characters, numbers finite, the stored folder must be the folder asked
  about. A file that fails any check counts as missing.
* Only the standard modules ``os``, ``json``, ``hashlib``, ``stat``, ``time`` (and ``re``, which `nodes`
  has loaded anyway) are imported, and nothing at import time touches the disk.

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

_OK, _MISSING, _UNSAFE = "ok", "missing", "unsafe"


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


def _check(path: Path) -> str:
    """`_OK` for a real directory (no symlink) of the current user, `_MISSING` when there is nothing, else `_UNSAFE`."""
    try:
        info = os.lstat(str(path))
    except FileNotFoundError:
        return _MISSING
    except OSError:
        return _UNSAFE
    if not stat.S_ISDIR(info.st_mode):  # a symlink is not one under lstat, nor is a file
        return _UNSAFE
    getuid = getattr(os, "getuid", None)
    if getuid is not None and info.st_uid != getuid():
        return _UNSAFE
    return _OK


def state_dir(create: bool = False) -> Optional[Path]:
    """The state folder, or None when it is unavailable (see the module docstring) or, without `create`, missing.

    With `create` a missing folder is made with mode ``0o700``. A folder that exists is used as it is.
    """
    base = _base()
    if base is None:
        return None
    if create:
        try:
            os.makedirs(str(base), mode=0o700, exist_ok=True)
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
    """The JSON object in the file at `path`, or None (missing, a symlink, too big, not UTF-8, not an object)."""
    try:
        raw = safeio.read_regular(path, MAX_BYTES + 1)
    except OSError:  # missing, a symlink or other non-regular file, unreadable
        return None
    if len(raw) > MAX_BYTES:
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


def prune_sessions(max_age: float = 14 * 86400, max_unlinks: int = 20) -> None:
    """Remove up to `max_unlinks` session files not modified for `max_age` seconds. Never raises, never follows links.

    Only regular files are removed (a link, a folder or a pipe in the way stays). A failed removal counts
    against `max_unlinks` too, so the work of one call is bounded.
    """
    try:
        directory = _subdir("sessions", False)
        if directory is None:
            return
        cutoff = time.time() - max_age
        attempts = 0
        with os.scandir(str(directory)) as entries:
            for entry in entries:
                if attempts >= max_unlinks:
                    break
                try:
                    if not entry.is_file(follow_symlinks=False) or entry.stat(follow_symlinks=False).st_mtime >= cutoff:
                        continue
                    attempts += 1
                    os.unlink(entry.path)
                except OSError:
                    continue
    except (OSError, ValueError):
        return
