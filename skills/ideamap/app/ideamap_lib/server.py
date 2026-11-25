"""Local HTTP server for ideamap: JSON API over the brainstorm folder plus the app's static files.

The server is a localhost service that any web page in the user's browser could try to
call, so every request passes the Host check (DNS rebinding) and the Origin check (CSRF)
before it is routed anywhere.
"""
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from ideamap_lib.nodes import ROOT_ID, NoRootError, load_folder

APP_DIR = Path(__file__).resolve().parent.parent
STATIC_RE = re.compile(r"/(vendor/)?[A-Za-z0-9._-]+\.(js|css|html)")
CONTENT_TYPES = {
    "html": "text/html; charset=utf-8",
    "js": "text/javascript; charset=utf-8",
    "css": "text/css; charset=utf-8",
}


class IdeamapServer(ThreadingHTTPServer):
    folder: Path
    write_lock: threading.Lock


class Handler(BaseHTTPRequestHandler):
    server: IdeamapServer

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - stdlib signature
        pass  # no request logging to stderr

    # -- entry points: every method goes through _dispatch, so the guards cannot be skipped --

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def _dispatch(self, method: str) -> None:
        if not self._guard():
            return
        path = urlsplit(self.path).path
        if method == "GET":
            if path == "/api/nodes":
                self._get_nodes()
            else:
                self._get_static(path)
        else:
            self._send_json(405, {"error": "method not allowed"})

    # -- guards --

    def _guard(self) -> bool:
        """Host check, then Origin check. Send the 403 and return False when one fails."""
        port = self.server.server_address[1]
        host = self.headers.get("Host")
        if host is None or host.lower() not in ("127.0.0.1:%d" % port, "localhost:%d" % port):
            self._send_json(403, {"error": "forbidden: unexpected Host header"})
            return False
        origin = self.headers.get("Origin")
        if origin is not None and origin.lower() not in (
            "http://127.0.0.1:%d" % port,
            "http://localhost:%d" % port,
        ):
            self._send_json(403, {"error": "forbidden: unexpected Origin header"})
            return False
        return True

    # -- GET handlers --

    def _get_nodes(self) -> None:
        folder = self.server.folder
        nodes, warnings = load_folder(folder)
        self._send_json(
            200,
            {"slug": folder.name, "nodes": [n.to_json() for n in nodes], "warnings": warnings},
            no_store=True,
        )

    def _get_static(self, path: str) -> None:
        if path == "/":
            path = "/index.html"
        if not STATIC_RE.fullmatch(path):
            self._send_json(404, {"error": "not found"})
            return
        file = APP_DIR / path[1:]
        try:
            data = file.read_bytes()
        except OSError:  # missing, or a directory
            self._send_json(404, {"error": "not found"})
            return
        self._send(200, data, CONTENT_TYPES[path.rsplit(".", 1)[1]])

    # -- responses --

    def _send_json(self, status: int, payload: object, no_store: bool = False) -> None:
        data = json.dumps(payload).encode("utf-8")
        self._send(status, data, "application/json; charset=utf-8", no_store)

    def _send(self, status: int, data: bytes, content_type: str, no_store: bool = False) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        if no_store:
            self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


def create_server(folder: Path, port: int = 0, host: str = "127.0.0.1") -> IdeamapServer:
    """Create (but do not start) the server for the brainstorm in `folder`.

    Raises ``NoRootError`` when `folder` has no ``root.md``. With ``port=0`` the OS picks
    a free port; read it from ``server.server_address[1]``.
    """
    folder = Path(folder)
    if not (folder / (ROOT_ID + ".md")).is_file():
        raise NoRootError("no root.md in %s" % folder)
    server = IdeamapServer((host, port), Handler)
    server.folder = folder
    server.write_lock = threading.Lock()
    return server
