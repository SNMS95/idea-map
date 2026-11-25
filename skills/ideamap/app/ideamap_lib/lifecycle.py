"""Starting and stopping the per-brainstorm server: pidfile, port choice, detaching, reuse.

``<folder>/.ideamap-server`` holds ``{"pid", "port"}`` of the server for that folder. A server is
only considered running when that pid exists *and* the port accepts a connection: the pid alone
could belong to some other process after a crash and a pid reuse.
"""
import json
import os
import signal
import socket
import subprocess
import sys
import time
import webbrowser
from pathlib import Path
from typing import Optional

from ideamap_lib import safeio
from ideamap_lib.nodes import ROOT_ID, NoRootError

HOST = "127.0.0.1"
PIDFILE_NAME = ".ideamap-server"
DEFAULT_PORT = 8765
WAIT_SECONDS = 5.0  # how long to wait for a detached server to come up, and for a stopped one to go away
IDEAMAP_PY = Path(__file__).resolve().parent.parent / "ideamap.py"


def _port_open(port: int, host: str = HOST, timeout: float = 1.0) -> bool:
    """Whether something accepts a TCP connection on `host`:`port`."""
    try:
        socket.create_connection((host, port), timeout=timeout).close()
    except OSError:
        return False
    return True


def pick_port(start: int = DEFAULT_PORT, host: str = HOST, span: int = 100) -> int:
    """The first port in ``[start, start + span)`` that can be bound on `host`.

    A port counts as busy when something already accepts connections on it, and otherwise when it
    cannot be bound. The connection check comes first because on macOS a bind to 127.0.0.1:P
    succeeds next to another process's 0.0.0.0:P or [::]:P listener once SO_REUSEADDR is set, and
    the new server would then take over that process's loopback traffic. The probe does set
    SO_REUSEADDR, like the real server (``allow_reuse_address``): a port that is only in
    TIME_WAIT after a stop is bindable for the server, so it must not be skipped.
    """
    for port in range(start, min(start + span, 65536)):
        if _port_open(port, host, timeout=0.3):
            continue
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((host, port))
            except OSError:
                continue
        return port
    raise RuntimeError("no free port in %d-%d" % (start, start + span - 1))


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except (ProcessLookupError, OverflowError):  # no such process (or a pid no system has)
        return False
    except PermissionError:  # it exists, it just is not ours
        return True
    return True


def live_server(folder: Path) -> Optional[dict]:
    """``{"pid", "port"}`` of the running server for `folder`, or None.

    A pidfile whose server is gone (or that cannot be read) is stale: it is deleted. One that is a
    symlink (or not a regular file) is not trusted either, since the folder may come from a cloned
    repository: it counts as stale, and only the link itself is deleted, never what it points to.
    """
    pidfile = Path(folder) / PIDFILE_NAME
    try:
        text = safeio.read_regular(pidfile, 4096).decode("utf-8", "replace")
    except safeio.UnsafeFileError:
        try:
            pidfile.unlink()
        except OSError:
            pass
        return None
    except OSError:
        return None
    try:
        info = json.loads(text)
        pid, port = info["pid"], info["port"]
        valid = type(pid) is int and pid > 0 and type(port) is int and 0 < port < 65536
    except (ValueError, KeyError, TypeError):
        valid = False
    if valid and _pid_alive(pid) and _port_open(port):
        return {"pid": pid, "port": port}
    pidfile.unlink(missing_ok=True)
    return None


def _write_pidfile(folder: Path, port: int) -> None:
    """Write the pidfile for this process in one step, so a reader never sees half of it.

    Through `safeio.write_atomically`: a new file under a random name, renamed over the pidfile,
    so a symlink planted at the pidfile name or at a guessable temporary name is never written through.
    """
    safeio.write_atomically(folder / PIDFILE_NAME, json.dumps({"pid": os.getpid(), "port": port}).encode("utf-8"))


def _url(port: int) -> str:
    return "http://%s:%d/" % (HOST, port)


def serve(folder: Path, port: Optional[int], foreground: bool, open_browser: bool) -> str:
    """Make sure a server for `folder` is running and return its URL.

    A live server is reused (and the browser is not opened again). Otherwise the server is
    started detached, in a new session with no terminal, so it outlives the caller. With
    `foreground` this process becomes the server instead: SIGTERM or Ctrl-C end it (as a
    ``SystemExit``, after the pidfile is removed). ``port=None`` takes the first free port from
    8765, ``port=0`` lets the OS choose.
    Raises ``NoRootError`` when `folder` has no ``root.md``, ``RuntimeError`` or ``OSError``
    when no server could be started.
    """
    folder = Path(folder)
    if not (folder / (ROOT_ID + ".md")).is_file():
        raise NoRootError("no root.md in %s" % folder)
    running = live_server(folder)
    if running is not None:
        return _url(running["port"])
    if port:  # before spawning: the child's stderr goes nowhere, so a busy port is reported here
        try:
            pick_port(port, span=1)
        except RuntimeError:
            raise RuntimeError("port %d is already in use" % port) from None
    if foreground:
        return _serve_foreground(folder, port, open_browser)
    return _serve_detached(folder, port, open_browser)


def _serve_detached(folder: Path, port: Optional[int], open_browser: bool) -> str:
    command = [sys.executable, str(IDEAMAP_PY), "serve", str(folder), "--foreground", "--no-browser"]
    if port is not None:
        command += ["--port", str(port)]
    proc = subprocess.Popen(
        command,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    deadline = time.monotonic() + WAIT_SECONDS
    while True:
        running = live_server(folder)
        if running is not None:
            break
        exit_code = proc.poll()
        if exit_code is not None:
            raise RuntimeError("the server stopped right after starting (exit code %d)" % exit_code)
        if time.monotonic() > deadline:
            proc.kill()
            proc.wait()
            raise RuntimeError("the server did not start within %g seconds" % WAIT_SECONDS)
        time.sleep(0.05)
    proc.returncode = 0  # the server is meant to outlive us and we never wait for it: no "still running" warning
    url = _url(running["port"])
    if open_browser:
        webbrowser.open(url)
    return url


def _serve_foreground(folder: Path, port: Optional[int], open_browser: bool) -> str:
    server = _create_server(folder, port)
    actual = server.server_address[1]
    url = _url(actual)

    def terminate(signum: int, frame: object) -> None:
        raise SystemExit(0)  # unwinds out of serve_forever into the cleanup below

    old_handlers = {s: signal.signal(s, terminate) for s in (signal.SIGTERM, signal.SIGINT)}
    try:
        _write_pidfile(folder, actual)
        print("ideamap: serving %s at %s (stop with Ctrl-C or `ideamap.py stop`)" % (folder, url),
              file=sys.stderr, flush=True)
        if open_browser:
            webbrowser.open(url)
        server.serve_forever()
    finally:
        (folder / PIDFILE_NAME).unlink(missing_ok=True)  # first, so no new `serve` reuses a dying server
        server.server_close()
        for s, handler in old_handlers.items():
            signal.signal(s, handler)
    return url


def _create_server(folder: Path, port: Optional[int]):
    """The bound server for `folder`; with ``port=None`` on the first free port (retrying if another process takes it first)."""
    from ideamap_lib.server import create_server  # not needed by the other commands, and slow to import

    if port is not None:
        return create_server(folder, port)
    for _ in range(4):
        try:
            return create_server(folder, pick_port())
        except OSError:
            pass
    return create_server(folder, pick_port())


def stop(folder: Path) -> bool:
    """Stop the server for `folder`; False when none is running.

    Waits until it has actually gone, so the port is free again when this returns.
    """
    running = live_server(folder)
    if running is None:
        return False
    try:
        os.kill(running["pid"], signal.SIGTERM)
    except ProcessLookupError:
        pass  # it ended by itself in the meantime
    deadline = time.monotonic() + WAIT_SECONDS
    while _port_open(running["port"]):
        if time.monotonic() > deadline:
            raise RuntimeError("the server (pid %d) did not stop within %g seconds" % (running["pid"], WAIT_SECONDS))
        time.sleep(0.05)
    (Path(folder) / PIDFILE_NAME).unlink(missing_ok=True)
    return True
