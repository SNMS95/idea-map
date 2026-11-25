"""Opening and writing the ``.ideamap-*`` files in a folder that may come from somebody else's repository.

A cloned repository can hold a symlink (or, from an archive, a named pipe) wherever it likes, and
the ``changes`` hook runs on every prompt in whatever project is open. So these files are never
read or written through a symlink, and only regular files are ever opened:

* `open_regular` opens with ``O_NOFOLLOW`` (a symlink as the last path component fails) and
  ``O_NONBLOCK`` (a named pipe cannot make the open wait), then checks the opened descriptor
  with ``fstat``. Where ``O_NOFOLLOW`` does not exist (Windows) the ``lstat`` check before the
  open is what is left.
* `write_atomically` writes a fresh temporary file next to the target and renames it over the
  target: the rename replaces a planted symlink itself, never the file it points to.

Only the last component of a path is checked: the folder is either chosen by the caller or found
without following links (see ``ideamap.py changes``).
"""
import errno
import os
import stat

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


def write_atomically(path, data: bytes) -> None:
    """Replace the file at `path` with `data` in one step, never writing through a symlink.

    The data goes to a new file in the same folder, created with ``O_EXCL`` (it must not exist) and
    ``O_NOFOLLOW`` under a random name nobody can plant ahead of time, and is renamed over `path`:
    a reader sees the old or the new content, and a symlink at `path` is replaced, not followed.
    The temporary file is removed on any failure (the error is raised as it was).
    """
    path = os.fspath(path)
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | NOFOLLOW | BINARY
    for _ in range(_TEMP_ATTEMPTS):
        temp = "%s.%s" % (path, os.urandom(8).hex())
        try:
            fd = os.open(temp, flags, 0o600)
        except FileExistsError:  # a planted or leftover file of that name: take another
            continue
        break
    else:
        raise FileExistsError(errno.EEXIST, "no free temporary name", path)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise
