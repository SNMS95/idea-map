"""Opening and writing the ``.ideamap-*`` files in a folder that may come from somebody else's repository.

A cloned repository can hold a symlink (or, from an archive, a named pipe) wherever it likes, and
the ``changes`` hook runs on every prompt in whatever project is open. So these files are never
read or written through a symlink, and only regular files are ever opened:

* `open_regular` opens with ``O_NOFOLLOW`` (a symlink as the last path component fails) and
  ``O_NONBLOCK`` (a named pipe cannot make the open wait), then checks the opened descriptor
  with ``fstat``. Where ``O_NOFOLLOW`` does not exist (Windows) the ``lstat`` check before the
  open is what is left.
* `create_temp` makes a fresh temporary file next to a target (random hidden name, ``O_EXCL`` and
  ``O_NOFOLLOW``), and `write_atomically` fills one and renames it over the target: the rename
  replaces a planted symlink itself, never the file it points to. The writers of the ``.ideamap-*``
  files, of the node files (the server) and of an export page go through these, never through a
  guessable temporary name such as ``<name>.tmp``. The one other writer, ``share._install`` (the
  ``import`` command), is safe for another reason: it writes into a staging folder that it makes
  itself under a random name (``uuid4``, 48 bits: nothing can be planted there ahead of time) and
  renames the files out of it.

Only the last component of a path is checked, so the folder holding the files has to be trusted
or looked at before: it is either chosen by the caller (an explicit ``changes <folder>``,
``serve <folder>`` or ``import`` folder argument may itself be a symlink, the caller meant it), or
found without following links (the hook's scan of ``./brainstorms``, see ``ideamap.py changes``,
and the default target of ``import``, which refuses a symlink there). A folder swapped for a
symlink between that look and the use is not guarded against.
"""
import errno
import os
import stat
from typing import Tuple

NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
NONBLOCK = getattr(os, "O_NONBLOCK", 0)
BINARY = getattr(os, "O_BINARY", 0)  # Windows: no newline translation, so byte offsets stay true
_REFUSED = (errno.ELOOP, errno.EMLINK, errno.ENXIO)  # a symlink under O_NOFOLLOW (BSD: EMLINK); a pipe nobody reads
_TEMP_ATTEMPTS = 10


class UnsafeFileError(OSError):
    """The path is a symlink or not a regular file, so it is not opened."""


def open_regular(path, flags: int, mode: int = 0o666) -> int:
    """Open `path` like ``os.open`` and return the descriptor, but only for a regular file that is no symlink.

    Raises `UnsafeFileError` for a symlink (dangling or not), a pipe, a device or a directory, and
    the usual ``OSError`` (``FileNotFoundError`` and so on) otherwise. ``O_CREAT`` in `flags`
    creates a missing file, never through a symlink.
    """
    path = os.fspath(path)
    try:
        before = os.lstat(path)
    except FileNotFoundError:
        before = None  # the open below creates it or reports it missing
    if before is not None and not stat.S_ISREG(before.st_mode):
        raise UnsafeFileError(errno.EINVAL, "not a regular file", path)
    try:
        fd = os.open(path, flags | NOFOLLOW | NONBLOCK | BINARY, mode)
    except OSError as e:
        if e.errno in _REFUSED:  # swapped for a symlink or a pipe since the lstat
            raise UnsafeFileError(e.errno, "not a regular file", path) from None
        raise
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise UnsafeFileError(errno.EINVAL, "not a regular file", path)
    except BaseException:
        os.close(fd)
        raise
    return fd


def read_regular(path, limit: int) -> bytes:
    """Up to `limit` bytes from the start of the regular file at `path` (`UnsafeFileError` as `open_regular`)."""
    with os.fdopen(open_regular(path, os.O_RDONLY), "rb") as f:
        return f.read(limit)


def read_regular_owned(path, limit: int) -> Tuple[bytes, int]:
    """Like `read_regular`, plus the owner of the file: ``(up to `limit` bytes, st_uid)``.

    The owner is what ``fstat`` says about the descriptor that was read, so it is the owner of the very
    file whose bytes are returned (no gap between looking at the path and reading it). On Windows ``st_uid``
    is always 0: compare it only where ``os.getuid`` exists.
    """
    with os.fdopen(open_regular(path, os.O_RDONLY), "rb") as f:
        return f.read(limit), os.fstat(f.fileno()).st_uid


def create_temp(path, mode: int = 0o600) -> Tuple[int, str]:
    """A new temporary file in the folder of `path`: ``(open descriptor, its path)``.

    The name is hidden (it starts with a dot, so ``*.md`` listings and the like never see it) and
    holds 64 random bits. The file is created with ``O_EXCL`` and ``O_NOFOLLOW``, so a file or symlink
    that somebody planted under that name is never opened or followed: that name is skipped for another.
    `mode` is the creation mode before the umask (the default is private; ``0o666`` gives what a plain
    ``open(path, "w")`` would). The caller writes, closes the descriptor, renames or links the file
    into place and deletes it on failure.
    """
    path = os.fspath(path)
    folder, name = os.path.split(path)
    hidden = name if name.startswith(".") else "." + name
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | NOFOLLOW | BINARY
    for _ in range(_TEMP_ATTEMPTS):
        temp = os.path.join(folder, "%s.%s.tmp" % (hidden, os.urandom(8).hex()))
        try:
            return os.open(temp, flags, mode), temp
        except FileExistsError:  # a planted or leftover file of that name: take another
            continue
    # not EEXIST: callers read FileExistsError as "the target name is taken"
    raise OSError(errno.EAGAIN, "no free temporary name", path)


def write_atomically(path, data: bytes, mode: int = 0o600) -> None:
    """Replace the file at `path` with `data` in one step, never writing through a symlink.

    The data goes to a new file from `create_temp` in the same folder, which is renamed over `path`:
    a reader sees the old or the new content, and a symlink at `path` is replaced, not followed.
    `mode` as for `create_temp`. The temporary file is removed on any failure (the error is raised
    as it was).
    """
    fd, temp = create_temp(path, mode)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(temp, os.fspath(path))
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise
