import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

from ideamap_lib import lifecycle
from tests.helpers import make_basic, req, run_main, symlink_or_skip

IDEAMAP_PY = Path(__file__).resolve().parent.parent / "skills" / "ideamap" / "app" / "ideamap.py"


def cli(*args, timeout=30):
    """Run the CLI in its own process; the timeout turns a hung server start into a failure."""
    return subprocess.run(
        [sys.executable, str(IDEAMAP_PY)] + [str(a) for a in args],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def port_in_time_wait():
    """A local port with no listener but a connection in TIME_WAIT: the server side closed first, as an HTTP server does.

    Skips the test on a platform where that does not keep the port from a plain bind, since the test
    would then prove nothing.
    """
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        port = listener.getsockname()[1]
        client = socket.create_connection(("127.0.0.1", port), timeout=5)
        conn, _ = listener.accept()
        conn.close()  # the active close: this side of the connection ends up in TIME_WAIT
        client.recv(1)  # sees the end of the stream, then closes too
        client.close()
    with socket.socket() as plain:  # no SO_REUSEADDR
        try:
            plain.bind(("127.0.0.1", port))
        except OSError:
            return port
    raise unittest.SkipTest("this platform leaves no TIME_WAIT port behind")


@contextmanager
def listening(family, address):
    """A real listening socket (SO_REUSEADDR set, like the stdlib servers) on `address` and an OS-chosen port."""
    with socket.socket(family, socket.SOCK_STREAM) as listener:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            listener.bind((address, 0))
        except OSError:
            raise unittest.SkipTest("cannot listen on %s here" % address) from None
        listener.listen(16)
        yield listener


def accepts_connections(port):
    try:
        socket.create_connection(("127.0.0.1", port), timeout=2).close()
        return True
    except OSError:
        return False


def write_pidfile(folder, pid, port):
    (folder / ".ideamap-server").write_text(json.dumps({"pid": pid, "port": port}), encoding="utf-8")


class PickPortTests(unittest.TestCase):
    def test_pick_port_skips_busy_port(self):
        with socket.socket() as busy:
            busy.bind(("127.0.0.1", 0))
            p = busy.getsockname()[1]
            picked = lifecycle.pick_port(p)
            self.assertNotEqual(picked, p)
            self.assertTrue(p < picked < p + 100)

    def test_pick_port_skips_a_port_with_an_active_listener_even_with_reuseaddr(self):
        with socket.socket() as listener:  # set up like the real server's socket
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            p = listener.getsockname()[1]
            self.assertNotEqual(lifecycle.pick_port(p), p)
            with self.assertRaises(RuntimeError):
                lifecycle.pick_port(p, span=1)

    def test_pick_port_skips_a_port_with_a_wildcard_ipv4_listener(self):
        with listening(socket.AF_INET, "0.0.0.0") as listener:  # what `python -m http.server` creates
            port = listener.getsockname()[1]
            with self.assertRaises(RuntimeError):
                lifecycle.pick_port(port, span=1)
            self.assertTrue(port < lifecycle.pick_port(port) < port + 100)

    def test_pick_port_skips_a_port_with_a_wildcard_ipv6_listener(self):
        with listening(socket.AF_INET6, "::") as listener:
            port = listener.getsockname()[1]
            with self.assertRaises(RuntimeError):
                lifecycle.pick_port(port, span=1)
            self.assertTrue(port < lifecycle.pick_port(port) < port + 100)

    def test_pick_port_accepts_a_port_in_time_wait(self):
        port = port_in_time_wait()  # the real server (SO_REUSEADDR) can bind it, so the probe must say so too
        self.assertEqual(lifecycle.pick_port(port, span=1), port)

    def test_pick_port_returns_a_free_start_port_itself(self):
        p = free_port()
        self.assertEqual(lifecycle.pick_port(p), p)

    def test_pick_port_raises_when_nothing_in_range_is_free(self):
        with socket.socket() as busy:
            busy.bind(("127.0.0.1", 0))
            with self.assertRaises(RuntimeError):
                lifecycle.pick_port(busy.getsockname()[1], span=1)

    def test_pick_port_never_goes_past_the_last_port(self):
        with socket.socket() as busy:
            try:
                busy.bind(("127.0.0.1", 65535))
            except OSError:
                self.skipTest("port 65535 is not available")
            with self.assertRaises(RuntimeError):
                lifecycle.pick_port(65535, span=100)


class LiveServerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.pidfile = self.folder / ".ideamap-server"

    def test_live_server_removes_stale_pidfile(self):
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        proc.wait()  # a pid that certainly is not running (and cannot be reused this fast)
        write_pidfile(self.folder, proc.pid, free_port())
        self.assertIsNone(lifecycle.live_server(self.folder))
        self.assertFalse(self.pidfile.exists())

    def test_live_server_returns_pid_and_port_of_a_live_server(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            write_pidfile(self.folder, os.getpid(), port)
            self.assertEqual(lifecycle.live_server(self.folder), {"pid": os.getpid(), "port": port})
        self.assertTrue(self.pidfile.exists())

    def test_live_pid_with_a_dead_port_counts_as_stale(self):
        write_pidfile(self.folder, os.getpid(), free_port())  # the pid exists, but it is not our server
        self.assertIsNone(lifecycle.live_server(self.folder))
        self.assertFalse(self.pidfile.exists())

    def test_live_server_without_pidfile_is_none(self):
        self.assertIsNone(lifecycle.live_server(self.folder))

    def test_live_server_treats_a_corrupt_pidfile_as_stale(self):
        for junk in (
            "", "not json", "[1]", "7", '{"pid": "x", "port": 1}', '{"pid": 0, "port": 1}', '{"pid": 5}',
            '{"pid": 99999999999999999999, "port": 1}', '{"pid": 5, "port": 70000}', '{"pid": true, "port": 1}',
        ):
            self.pidfile.write_text(junk, encoding="utf-8")
            self.assertIsNone(lifecycle.live_server(self.folder), junk)
            self.assertFalse(self.pidfile.exists(), junk)

    def test_stop_without_a_server_is_false(self):
        self.assertFalse(lifecycle.stop(self.folder))
        write_pidfile(self.folder, os.getpid(), free_port())
        self.assertFalse(lifecycle.stop(self.folder))
        self.assertFalse(self.pidfile.exists())


class PidfileSymlinkTests(unittest.TestCase):
    """`.ideamap-server` lives in a folder that may come from a cloned repository: nothing is written or trusted through a symlink."""

    VICTIM = b"precious user data\n"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.pidfile = self.folder / ".ideamap-server"
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        self.victim = Path(outside.name) / "victim.txt"
        self.victim.write_bytes(self.VICTIM)

    def folder_entries(self):
        return sorted(p.name for p in self.folder.iterdir())

    def test_write_pidfile_replaces_a_symlink_at_the_pidfile_name_and_leaves_its_target_alone(self):
        symlink_or_skip(self.victim, self.pidfile)
        lifecycle._write_pidfile(self.folder, 4242)
        self.assertEqual(self.victim.read_bytes(), self.VICTIM)
        self.assertFalse(self.pidfile.is_symlink())
        self.assertEqual(json.loads(self.pidfile.read_text(encoding="utf-8")), {"pid": os.getpid(), "port": 4242})
        self.assertEqual(self.folder_entries(), [".ideamap-server"])

    def test_write_pidfile_does_not_write_through_a_symlink_at_the_old_predictable_temp_name(self):
        symlink_or_skip(self.victim, self.folder / ".ideamap-server.tmp")
        lifecycle._write_pidfile(self.folder, 4242)
        self.assertEqual(self.victim.read_bytes(), self.VICTIM)
        self.assertTrue((self.folder / ".ideamap-server.tmp").is_symlink())  # planted names are left as they were
        self.assertEqual(json.loads(self.pidfile.read_text(encoding="utf-8"))["port"], 4242)

    def test_write_pidfile_uses_a_new_unpredictable_temp_name_each_time(self):
        names = []
        real_replace = os.replace

        def spy(src, dst):
            names.append(os.path.basename(src))
            real_replace(src, dst)

        with mock.patch("os.replace", side_effect=spy):
            for _ in range(5):
                lifecycle._write_pidfile(self.folder, 1)
        self.assertEqual(len(set(names)), 5)
        for name in names:
            self.assertTrue(name.startswith(".ideamap-server."), name)
            self.assertNotEqual(name, ".ideamap-server.tmp")

    def test_write_pidfile_leaves_no_temporary_file_when_it_fails(self):
        with mock.patch("os.replace", side_effect=OSError("boom")):
            with self.assertRaises(OSError):
                lifecycle._write_pidfile(self.folder, 1)
        self.assertEqual(self.folder_entries(), [])

    def test_live_server_does_not_trust_a_symlinked_pidfile(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            real = self.folder / "real-pidfile"  # a perfectly good pidfile of a running "server", behind a link
            write_pidfile(self.folder, os.getpid(), listener.getsockname()[1])
            os.replace(str(self.pidfile), str(real))
            symlink_or_skip(real, self.pidfile)
            self.assertIsNone(lifecycle.live_server(self.folder))
            self.assertFalse(lifecycle.stop(self.folder))
        self.assertTrue(real.exists())  # what the link pointed to is not touched
        self.assertFalse(self.pidfile.is_symlink())  # the link itself is treated as a stale pidfile

    def test_live_server_does_not_follow_a_symlinked_pidfile_to_a_victim(self):
        symlink_or_skip(self.victim, self.pidfile)
        self.assertIsNone(lifecycle.live_server(self.folder))
        self.assertEqual(self.victim.read_bytes(), self.VICTIM)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_live_server_does_not_hang_on_a_named_pipe_as_the_pidfile(self):
        os.mkfifo(str(self.pidfile))
        result = []
        worker = threading.Thread(target=lambda: result.append(lifecycle.live_server(self.folder)), daemon=True)
        worker.start()
        worker.join(5)
        self.assertFalse(worker.is_alive(), "live_server blocked on a named pipe")
        self.assertEqual(result, [None])


SLOW_SERVER = """
import json, signal, socket, sys, time
delay = float(sys.argv[1])  # how long it takes to shut down; negative: never
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen(5)
def on_term(signum, frame):
    if delay >= 0:
        time.sleep(delay)
        sys.exit(0)
signal.signal(signal.SIGTERM, on_term)
print(listener.getsockname()[1], flush=True)
listener.settimeout(0.05)
while True:
    try:
        listener.accept()[0].close()
    except socket.timeout:
        pass
"""


class StopTests(unittest.TestCase):
    """`stop` against a stand-in server that takes its time (or refuses) to shut down."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)

    def start(self, delay):
        proc = subprocess.Popen([sys.executable, "-c", SLOW_SERVER, str(delay)], stdout=subprocess.PIPE, text=True)

        def reap():
            proc.kill()
            proc.wait()
            proc.stdout.close()

        self.addCleanup(reap)
        port = int(proc.stdout.readline())
        write_pidfile(self.folder, proc.pid, port)
        return proc, port

    def test_stop_returns_only_once_the_server_is_gone(self):
        proc, port = self.start(0.5)
        self.assertTrue(lifecycle.stop(self.folder))
        self.assertFalse(accepts_connections(port))
        self.assertFalse((self.folder / ".ideamap-server").exists())

    def test_stop_gives_up_on_a_server_that_will_not_stop(self):
        proc, port = self.start(-1)
        with mock.patch.object(lifecycle, "WAIT_SECONDS", 0.3):
            with self.assertRaisesRegex(RuntimeError, "did not stop"):
                lifecycle.stop(self.folder)
        self.assertTrue((self.folder / ".ideamap-server").exists())  # still running: keep the pidfile


class ServeTests(unittest.TestCase):
    """Starts real detached servers; the cleanups stop them even when an assertion fails."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = make_basic(Path(tmp.name))
        self.pidfile = self.folder / ".ideamap-server"
        self.addCleanup(lifecycle.stop, self.folder)  # registered after tmp.cleanup, so it runs first

    def test_serve_reuse_and_stop(self):
        first = cli("serve", self.folder, "--no-browser", "--port", "0")
        self.assertEqual(first.returncode, 0, first.stderr)
        url = first.stdout.strip()
        self.assertRegex(url, r"^http://127\.0\.0\.1:\d+/$")
        self.assertEqual(first.stdout, url + "\n")
        port = int(url.rsplit(":", 1)[1].rstrip("/"))

        status, body = req(url, "GET", "/api/nodes")  # still answering although the CLI has exited
        self.assertEqual(status, 200)
        self.assertEqual({n["id"] for n in body["nodes"]}, {"root", "q1", "o1", "o2"})
        info = json.loads(self.pidfile.read_text(encoding="utf-8"))
        self.assertEqual(info["port"], port)
        self.assertEqual(os.getsid(info["pid"]), info["pid"])  # its own session: it outlives the caller

        second = cli("serve", self.folder, "--no-browser", "--port", "0")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(second.stdout, first.stdout)
        self.assertEqual(json.loads(self.pidfile.read_text(encoding="utf-8")), info)  # no second server

        stopped = cli("stop", self.folder)
        self.assertEqual(stopped.returncode, 0, stopped.stderr)
        self.assertFalse(self.pidfile.exists())
        self.assertFalse(accepts_connections(port))

        again = cli("stop", self.folder)  # stopping twice is fine
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(again.stdout, "")

    def test_serve_without_port_picks_the_first_free_one(self):
        url = lifecycle.serve(self.folder, None, False, False)
        port = int(url.rsplit(":", 1)[1].rstrip("/"))
        self.assertTrue(8765 <= port < 8865)
        self.assertEqual(lifecycle.live_server(self.folder)["port"], port)
        self.assertTrue(lifecycle.stop(self.folder))
        self.assertFalse(accepts_connections(port))

    def test_serve_opens_the_browser_once_for_a_new_server(self):
        with mock.patch("ideamap_lib.lifecycle.webbrowser.open") as opened:
            url = lifecycle.serve(self.folder, 0, False, True)
            opened.assert_called_once_with(url)
        with mock.patch("ideamap_lib.lifecycle.webbrowser.open") as opened:
            self.assertEqual(lifecycle.serve(self.folder, 0, False, True), url)  # reuse: no second tab
            opened.assert_not_called()

    def test_serve_can_restart_on_the_same_explicit_port_right_after_stop(self):
        url = lifecycle.serve(self.folder, 0, False, False)
        port = int(url.rsplit(":", 1)[1].rstrip("/"))
        self.assertEqual(req(url, "GET", "/api/nodes")[0], 200)  # one served request leaves the port in TIME_WAIT
        self.assertTrue(lifecycle.stop(self.folder))
        code, out, err = run_main(["serve", self.folder, "--no-browser", "--port", port])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(out, "http://127.0.0.1:%d/\n" % port)
        self.assertEqual(lifecycle.live_server(self.folder)["port"], port)

    def test_serve_does_not_open_the_browser_when_told_not_to(self):
        with mock.patch("ideamap_lib.lifecycle.webbrowser.open") as opened:
            url = lifecycle.serve(self.folder, 0, False, False)
            opened.assert_not_called()
        self.assertTrue(url.startswith("http://127.0.0.1:"))

    def test_serve_reports_a_server_that_dies_on_start(self):
        script = self.folder / "dies.py"
        script.write_text("import sys\nsys.exit(3)\n", encoding="utf-8")
        with mock.patch.object(lifecycle, "IDEAMAP_PY", script):
            with self.assertRaisesRegex(RuntimeError, "exit code 3"):
                lifecycle.serve(self.folder, 0, False, False)

    def test_serve_gives_up_on_a_server_that_never_comes_up(self):
        script = self.folder / "hangs.py"
        script.write_text("import time\ntime.sleep(60)\n", encoding="utf-8")
        started = []
        real_popen = subprocess.Popen

        def tracking_popen(*args, **kwargs):
            started.append(real_popen(*args, **kwargs))
            return started[-1]

        with mock.patch.object(lifecycle, "IDEAMAP_PY", script), mock.patch.object(lifecycle, "WAIT_SECONDS", 0.3), \
                mock.patch("ideamap_lib.lifecycle.subprocess.Popen", tracking_popen):
            with self.assertRaisesRegex(RuntimeError, "did not start"):
                lifecycle.serve(self.folder, 0, False, False)
        self.assertIsNotNone(started[0].poll())  # the child was killed, not left running

    def test_serve_replaces_a_stale_pidfile(self):
        write_pidfile(self.folder, os.getpid(), free_port())  # alive pid, dead port
        url = lifecycle.serve(self.folder, 0, False, False)
        info = lifecycle.live_server(self.folder)
        self.assertEqual(url, "http://127.0.0.1:%d/" % info["port"])
        self.assertNotEqual(info["pid"], os.getpid())

    def test_serve_fails_cleanly_when_the_port_is_taken(self):
        with socket.socket() as busy:
            busy.bind(("127.0.0.1", 0))
            busy.listen(1)
            port = busy.getsockname()[1]
            for extra in ([], ["--foreground"]):  # detached: the parent notices; foreground: the bind fails
                code, out, err = run_main(["serve", self.folder, "--no-browser", "--port", port] + extra)
                self.assertEqual((code, out), (2, ""), extra)
                self.assertTrue(err.startswith("error: "), err)
                self.assertIn("in use", err)
        self.assertFalse(self.pidfile.exists())

    def test_serve_refuses_a_port_held_by_a_wildcard_listener(self):
        with listening(socket.AF_INET, "0.0.0.0") as listener:  # it would answer on 127.0.0.1 too: do not shadow it
            code, out, err = run_main(["serve", self.folder, "--no-browser", "--port", listener.getsockname()[1]])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("in use", err)
        self.assertFalse(self.pidfile.exists())

    def test_foreground_refuses_a_port_held_by_a_wildcard_listener(self):
        with listening(socket.AF_INET, "0.0.0.0") as listener:
            result = cli("serve", self.folder, "--foreground", "--no-browser", "--port", listener.getsockname()[1],
                         timeout=10)  # if it wrongly starts serving, it never returns
        self.assertEqual((result.returncode, result.stdout), (2, ""))
        self.assertIn("in use", result.stderr)
        self.assertFalse(self.pidfile.exists())

    def test_foreground_serves_and_removes_the_pidfile_on_sigterm(self):
        proc = subprocess.Popen(
            [sys.executable, str(IDEAMAP_PY), "serve", str(self.folder), "--foreground", "--no-browser", "--port", "0"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

        def reap():
            if proc.poll() is None:
                proc.kill()
            proc.wait()

        self.addCleanup(reap)
        deadline = time.time() + 10
        while not self.pidfile.exists() and proc.poll() is None and time.time() < deadline:
            time.sleep(0.05)
        info = json.loads(self.pidfile.read_text(encoding="utf-8"))
        self.assertEqual(info["pid"], proc.pid)
        status, _ = req("http://127.0.0.1:%d" % info["port"], "GET", "/api/nodes")
        self.assertEqual(status, 200)

        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(timeout=10), 0)
        self.assertFalse(self.pidfile.exists())
        self.assertFalse(accepts_connections(info["port"]))

    def test_serve_without_root_exit_2(self):
        (self.folder / "root.md").unlink()
        code, out, err = run_main(["serve", self.folder, "--no-browser", "--port", "0"])
        self.assertEqual(code, 2)
        self.assertEqual(out, "")
        self.assertEqual(err, "error: no root.md in %s\n" % self.folder)
        self.assertFalse(self.pidfile.exists())

    def test_serve_rejects_a_bad_port(self):
        for bad in ("-1", "65536", "http"):
            with self.assertRaises(SystemExit) as raised:
                run_main(["serve", self.folder, "--no-browser", "--port", bad])
            self.assertEqual(raised.exception.code, 2, bad)
        self.assertFalse(self.pidfile.exists())


if __name__ == "__main__":
    unittest.main()
