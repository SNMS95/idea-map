"""Local HTTP server for ideamap: JSON API over the brainstorm folder plus the app's static files.

The server is a localhost service that any web page in the user's browser could try to
call, so every request passes the Host check (DNS rebinding) and the Origin check (CSRF)
before it is routed anywhere. Writes additionally need a JSON Content-Type, and every
check-and-write on the folder runs under ``server.write_lock``. An idea's full page (``GET /page/<id>``) holds
text from the folder, which may come from somebody else: it is cleaned (`pages`) and sent under `PAGE_POLICY`, so it
cannot run scripts, call this API or load anything.
"""
import errno
import json
import os
import re
import stat
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Dict, Optional
from urllib.parse import urlsplit

from ideamap_lib import safeio, state
from ideamap_lib.activity import log_event, printable_path
from ideamap_lib.nodes import (
    BRAINSTORMS_DIR,
    KINDS,
    NOTES_HEADING,
    ROOT_ID,
    SLUG_RE,
    STATUSES,
    Node,
    NodeFormatError,
    NoRootError,
    build_tree,
    clean_value,
    descendants,
    has_notes_heading,
    load_folder,
    normalize_newlines,
    now_iso,
    parse_node,
    serialize_node,
    slugify_unique,
    valid_field_key,
)

APP_DIR = Path(__file__).resolve().parent.parent
STATIC_RE = re.compile(r"/(vendor/)?[A-Za-z0-9._-]+\.(js|css|html)")
CONTENT_TYPES = {
    "html": "text/html; charset=utf-8",
    "js": "text/javascript; charset=utf-8",
    "css": "text/css; charset=utf-8",
}
NODES_PATH = "/api/nodes"
NODE_PREFIX = "/api/nodes/"
FOCUS_PATH = "/api/focus"
EXPAND_PATH = "/api/expand"
EXPORT_PATH = "/api/export"
PAGE_PREFIX = "/page/"
ALLOW = "GET, PUT, POST, DELETE"
FOCUS_ALLOW = "PUT, DELETE"
# a page is a document of its own origin without scripts: not the app's, so it could not call the API either
PAGE_POLICY = ("sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; "
               "img-src data:; form-action 'none'; base-uri 'none'")
MAX_BODY = 1024 * 1024
CREATABLE_KINDS = ("question", "option")
ENUMS = {"status": STATUSES, "kind": KINDS}


class ApiError(Exception):
    """A request that must be answered with an error status and ``{"error": message, **extra}``."""

    def __init__(self, status: int, message: str, extra: Optional[dict] = None) -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra or {}


class IdeamapServer(ThreadingHTTPServer):
    folder: Path
    write_lock: threading.Lock

    def handle_error(self, request: object, client_address: object) -> None:
        pass  # a dying connection must not dump a traceback on the terminal that started the server


def project_dir(folder: Path) -> Optional[str]:
    """The project that holds the brainstorm in `folder`, or None.

    That is the real path's grandparent, and only for ``<project>/brainstorms/<slug>``: the parent folder
    is named ``brainstorms``, the folder's name is a slug, the project is not the filesystem root, and both
    paths are one plain line of text
    (the browser puts the project path into a command for the user to run, so nothing odd may get through).
    """
    try:
        real = os.path.realpath(str(folder))
    except (OSError, ValueError):
        return None
    parent = os.path.dirname(real)
    project = os.path.dirname(parent)
    if os.path.basename(parent) != BRAINSTORMS_DIR.name or not SLUG_RE.match(os.path.basename(real)):
        return None
    if not all(_plain_path(path) for path in (real, project)):
        return None
    return project


def _plain_path(path: str) -> bool:
    """`path` is absolute, one line of plain text (no control, bidi or other hidden characters) and not the
    filesystem root: fit to be put into a command the user runs, or a link."""
    return os.path.isabs(path) and printable_path(Path(path)) == path and os.path.dirname(path) != path


def plugin_dir(app_dir: Optional[Path] = None) -> Optional[str]:
    """The root of the Claude Code plugin this app belongs to, or None.

    The app lives at ``<root>/skills/<skill>/app``; `<root>` counts as a plugin only when
    ``<root>/.claude-plugin`` is a real folder and ``plugin.json`` in it a regular file (neither a symlink)
    and `<root>` passes the checks `project_dir` makes. A copied plain skill has none. An installed copy
    (under ``plugins/cache/`` or ``plugins/marketplaces/`` of a Claude Code configuration) gives None too:
    the plugin is installed, and the install command would re-point the user's marketplace at that copy.
    The browser offers ``claude --plugin-dir <root>`` and the install command for it. `app_dir` defaults to
    this app (`APP_DIR`, already resolved, so symlinks are followed before the path is looked at).
    """
    app = Path(APP_DIR if app_dir is None else app_dir)
    if len(app.parents) < 3 or app.parents[1].name != "skills":
        return None
    root = str(app.parents[2])
    if not _plain_path(root) or _installed_copy(Path(root)):
        return None
    meta = os.path.join(root, ".claude-plugin")
    try:
        meta_info = os.lstat(meta)
        info = os.lstat(os.path.join(meta, "plugin.json"))
    except (OSError, ValueError):
        return None
    return root if stat.S_ISDIR(meta_info.st_mode) and stat.S_ISREG(info.st_mode) else None


def _installed_copy(root: Path) -> bool:
    """`root` lies under ``plugins/cache`` or ``plugins/marketplaces`` (two consecutive folders, any case: macOS
    names are case-insensitive), where Claude Code keeps the plugins it installed."""
    names = [part.lower() for part in root.parts]
    return any(a == "plugins" and b in ("cache", "marketplaces") for a, b in zip(names, names[1:]))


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

    def do_HEAD(self) -> None:
        self._dispatch("HEAD")

    def do_OPTIONS(self) -> None:
        self._dispatch("OPTIONS")

    def do_PATCH(self) -> None:
        self._dispatch("PATCH")

    def _dispatch(self, method: str) -> None:
        """Guards, then routing; the one place that turns failures into JSON error responses."""
        try:
            if not self._guard():
                return
            try:
                path = urlsplit(self.path).path
            except ValueError:
                raise ApiError(400, "malformed request target") from None
            self._route(method, path)
        except ApiError as e:
            self._send_json(e.status, dict(e.extra, error=e.message))
        except Exception:  # noqa: BLE001 - never leak a traceback to the client or the terminal
            self._send_json(500, {"error": "internal error"})

    def _route(self, method: str, path: str) -> None:
        if path == FOCUS_PATH:
            self._route_focus(method)
        elif path == EXPAND_PATH:
            if method == "POST":
                self._post_expand()
            else:
                self._method_not_allowed("POST")
        elif path.startswith(PAGE_PREFIX):
            if method == "GET":  # a page is written by Claude as a file, never through the app
                self._get_page(path[len(PAGE_PREFIX):])
            else:
                self._method_not_allowed("GET")
        elif method == "GET":
            if path == NODES_PATH:
                self._get_nodes()
            elif path == EXPORT_PATH:
                self._get_export()
            else:
                self._get_static(path)
        elif method == "POST" and path == NODES_PATH:
            self._post_node()
        elif method == "PUT" and path.startswith(NODE_PREFIX):
            self._put_node(path[len(NODE_PREFIX):])
        elif method == "DELETE" and path.startswith(NODE_PREFIX):
            self._delete_node(path[len(NODE_PREFIX):])
        else:
            self._method_not_allowed(ALLOW)

    def _route_focus(self, method: str) -> None:
        """`/api/focus` takes PUT and DELETE only (GET would otherwise fall through to the static files)."""
        if method == "PUT":
            self._put_focus()
        elif method == "DELETE":
            self._delete_focus()
        else:
            self._method_not_allowed(FOCUS_ALLOW)

    def _method_not_allowed(self, allow: str) -> None:
        self._send_json(405, {"error": "method not allowed"}, {"Allow": allow})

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
        from ideamap_lib import pages  # see `_get_page`

        folder = self.server.folder
        nodes, warnings = load_folder(folder)
        # the real folder's name, as `project_dir` takes the real path: the app's starter prompt (brainstorms/<slug>)
        # and its command (cd <project>) then agree for a symlinked folder; `serve .` gets the directory's own name too
        slug = Path(os.path.realpath(str(folder))).name
        focus = state.read_focus(folder)  # the one read of the state this poll makes
        focused = focus["id"] if focus is not None and focus["id"] in {n.id for n in nodes} else None
        self._send_json(
            200,
            {
                "slug": slug,
                "nodes": [n.to_json() for n in nodes],
                "warnings": warnings,
                "focus": focused,
                "pages": pages.list_pages(folder, [n.id for n in nodes]),  # when each write-up was written
                "project": project_dir(folder),
                "pluginDir": plugin_dir(),
            },
            {"Cache-Control": "no-store"},
        )

    def _get_page(self, node_id: str) -> None:
        """The full page of an idea (`pages.page_parts`), under a policy that lets it run and load nothing."""
        from ideamap_lib import pages  # imported here, when a page is asked for: it brings in subprocess

        self._body_id({"id": node_id})
        nodes, _ = load_folder(self.server.folder)
        node = next((n for n in nodes if n.id == node_id), None)
        if node is None:
            raise ApiError(404, "no such idea: " + node_id)
        data = "".join(pages.page_parts(self.server.folder, node, nodes)).encode("utf-8", "replace")
        self._send(200, data, CONTENT_TYPES["html"], {
            "Content-Security-Policy": PAGE_POLICY,  # with the one of `end_headers`: a browser applies both
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        })

    def _get_export(self) -> None:
        """The map as one HTML file to share, as ``ideamap.py export`` writes it, sent as a download."""
        from ideamap_lib import share  # imported here, when a file is asked for

        try:
            slug, page = share.export_page(self.server.folder)
        except share.ShareError as e:
            raise ApiError(500, str(e)) from None
        self._send(200, page.encode("utf-8"), CONTENT_TYPES["html"], {
            "Content-Disposition": 'attachment; filename="%s.html"' % slug,  # a slug: a-z, 0-9 and "-"
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        })

    def _get_static(self, path: str) -> None:
        if path == "/":
            path = "/index.html"
        if not STATIC_RE.fullmatch(path):
            raise ApiError(404, "not found")
        try:
            data = (APP_DIR / path[1:]).read_bytes()
        except OSError:  # missing, or a directory
            raise ApiError(404, "not found") from None
        self._send(200, data, CONTENT_TYPES[path.rsplit(".", 1)[1]])

    # -- write handlers: each takes write_lock around its whole check-and-write --

    def _put_node(self, node_id: str) -> None:
        """Update one node. ``mtime`` is the file mtime the client last saw; a mismatch is a 409."""
        self._check_id(node_id)
        body = self._read_json_object()
        with self.server.write_lock:
            stored = self._read_node(node_id)
            client_mtime = body.get("mtime")
            if isinstance(client_mtime, bool) or not isinstance(client_mtime, (int, float)):
                raise ApiError(400, "mtime must be the number from the last read")
            updated = self._updated_node(stored, body)
            if client_mtime != stored.mtime:
                raise ApiError(409, "the file changed on disk since you loaded it",
                               {"current": stored.to_json()})
            saved = self._write_node(updated)
            log_event(self.server.folder, "updated", node_id)
        self._send_json(200, saved.to_json())

    def _post_node(self) -> None:
        """Create a child node under ``parent``; the id is slugged from the title."""
        body = self._read_json_object()
        parent, kind, title = body.get("parent"), body.get("kind"), body.get("title")
        if kind not in CREATABLE_KINDS:
            raise ApiError(400, "kind must be one of: " + ", ".join(CREATABLE_KINDS))
        if not isinstance(parent, str) or not isinstance(title, str):
            raise ApiError(400, "parent and title must be strings")
        folder = self.server.folder
        with self.server.write_lock:
            nodes, _ = load_folder(folder)
            known = {n.id for n in nodes}
            if parent not in known:
                raise ApiError(404, "no such parent idea: " + parent)
            # every .md name is taken, loadable or not and whatever its case: slugs are lowercase,
            # but on a case-insensitive filesystem "readme" would overwrite the user's Readme.md
            taken = {name[:-3].lower() for name in os.listdir(str(folder)) if name.lower().endswith(".md")}
            node = Node(slugify_unique(title, taken), {
                "title": clean_value(title),
                "parent": parent,
                "kind": kind,
                "status": "open",
                "summary": "",
                "created": now_iso(),
            })
            try:
                saved = self._write_node(node, create=True)
            except FileExistsError:  # the name was taken after all (the OS is the judge): never overwrite
                raise ApiError(409, "a file with that name already exists; try again") from None
            log_event(folder, "created", node.id)
        self._send_json(201, saved.to_json())

    def _delete_node(self, node_id: str) -> None:
        """Delete a node and all its descendants."""
        self._check_id(node_id)
        if node_id == ROOT_ID:
            raise ApiError(400, "the root idea cannot be deleted")
        folder = self.server.folder
        with self.server.write_lock:
            nodes, _ = load_folder(folder)
            if node_id not in {n.id for n in nodes}:
                raise ApiError(404, "no such idea: " + node_id)
            ids = [node_id] + descendants(build_tree(nodes), node_id)
            for victim in reversed(ids):  # children first: an interrupted delete leaves no orphans
                (folder / (victim + ".md")).unlink(missing_ok=True)
            focus = state.read_focus(folder)
            if focus is not None and focus["id"] in ids:
                state.clear_focus(folder)  # best effort: the delete is done, and GET ignores a focus without a node
            for victim in ids:
                log_event(folder, "deleted", victim)
        self._send_json(200, {"deleted": ids})

    def _post_expand(self) -> None:
        """Ask for a write-up of the idea ``id``: a line in the activity log, which the prompt hook shows to Claude."""
        node_id = self._body_id(self._read_json_object())
        folder = self.server.folder
        with self.server.write_lock:
            if node_id not in {n.id for n in load_folder(folder)[0]}:
                raise ApiError(404, "no such idea: " + node_id)
            try:
                recorded = log_event(folder, "expand", node_id)
            except OSError:  # a read-only folder, a full disk
                recorded = False
            if not recorded:
                raise ApiError(503, "cannot record the request; tell Claude instead: expand " + node_id)
        self._send_json(200, {"id": node_id})

    def _put_focus(self) -> None:
        """Set the focus to the idea ``id``. It lives in the user's state folder, not in the brainstorm."""
        node_id = self._body_id(self._read_json_object())
        folder = self.server.folder
        with self.server.write_lock:
            nodes, _ = load_folder(folder)
            if node_id not in {n.id for n in nodes}:
                raise ApiError(404, "no such idea: " + node_id)
            if not state.write_focus(folder, node_id):
                raise ApiError(503, state.unavailable_message("cannot store the focus"))
        self._send_json(200, {"focus": node_id})

    def _delete_focus(self) -> None:
        """Clear the focus; fine when there is none."""
        with self.server.write_lock:
            if not state.clear_focus(self.server.folder):
                raise ApiError(503, state.unavailable_message("cannot clear the focus"))
        self._send_json(200, {"focus": None})

    # -- helpers for the write handlers --

    @classmethod
    def _body_id(cls, body: dict) -> str:
        """The ``id`` of a request; 400 unless it is a slug of at most `state.MAX_ID_LEN` characters."""
        node_id = body.get("id")
        if not isinstance(node_id, str) or len(node_id) > state.MAX_ID_LEN:
            raise ApiError(400, "invalid id (a string of a-z, 0-9 and '-', at most %d characters)" % state.MAX_ID_LEN)
        cls._check_id(node_id)
        return node_id

    @staticmethod
    def _check_id(node_id: str) -> None:
        if not SLUG_RE.match(node_id):
            raise ApiError(400, "invalid id (use a-z, 0-9 and '-')")

    def _read_json_object(self) -> dict:
        """The request body as a dict; 415 unless it is declared JSON, 400/413 when it is unusable."""
        if self.headers.get_content_type() != "application/json":
            raise ApiError(415, "Content-Type must be application/json")
        length = self.headers.get("Content-Length", "")
        if not (length.isascii() and length.isdigit()):
            raise ApiError(400, "Content-Length header required")
        if int(length) > MAX_BODY:
            raise ApiError(413, "request body too large")
        try:
            data = json.loads(self.rfile.read(int(length)).decode("utf-8"))
        except (ValueError, RecursionError):  # bad JSON, bad UTF-8, or nested too deeply
            raise ApiError(400, "request body must be valid JSON") from None
        if not isinstance(data, dict):
            raise ApiError(400, "request body must be a JSON object")
        return data

    def _read_node(self, node_id: str) -> Node:
        """Load one node from disk; its ``mtime`` is read before its text, so a race can only cause a 409."""
        path = self.server.folder / (node_id + ".md")
        try:
            mtime = path.stat().st_mtime
            node = parse_node(node_id, path.read_text(encoding="utf-8"))
        except OSError as e:
            if e.errno in (errno.ENOENT, errno.ENAMETOOLONG):
                raise ApiError(404, "no such idea: " + node_id) from None
            raise
        except (NodeFormatError, UnicodeDecodeError) as e:
            raise ApiError(422, "%s.md cannot be read as an idea (%s); fix the file first" % (node_id, e)) from None
        node.mtime = mtime
        return node

    @staticmethod
    def _updated_node(stored: Node, body: dict) -> Node:
        """`stored` with the request's changes applied; 400 for anything that would corrupt the file or the tree.

        ``fields`` are merged into the stored ones, so unknown keys and key order survive, and a
        value that is not being changed is never re-validated (a hand-edited status must stay saveable).
        """
        fields_in = body.get("fields", {})
        if not isinstance(fields_in, dict):
            raise ApiError(400, "fields must be an object")
        fields = dict(stored.fields)
        for key, value in fields_in.items():
            if key == "id":  # the id is the file name
                continue
            if not valid_field_key(key):
                raise ApiError(400, "invalid field name: %r" % key)
            if not isinstance(value, str):
                raise ApiError(400, "field %s must be a string" % key)
            value = clean_value(value)
            if key == "parent" and value != stored.parent:
                raise ApiError(400, "an idea cannot be moved: parent must stay %r" % stored.parent)
            if key in ENUMS and value != stored.fields.get(key) and value not in ENUMS[key]:
                raise ApiError(400, "%s must be one of: %s" % (key, ", ".join(ENUMS[key])))
            fields[key] = value
        details = body.get("details", stored.details)
        notes = body.get("notes", stored.notes)
        if not isinstance(details, str) or not isinstance(notes, str):
            raise ApiError(400, "details and notes must be strings")
        # \r and \r\n are line breaks on reload (universal newlines): check and store what a reload sees
        details = normalize_newlines(details)
        notes = normalize_newlines(notes)
        if has_notes_heading(details):
            # on reload this line would start the user's Notes section and swallow the rest
            raise ApiError(400, "details must not contain a '%s' line; put that text in notes" % NOTES_HEADING)
        return Node(stored.id, fields, details, notes)

    def _write_node(self, node: Node, create: bool = False) -> Node:
        """Write `node` to its file atomically; return it as a reload would see it, with its mtime.

        With `create`, raise FileExistsError rather than replace a file that already has the name
        (as the filesystem compares names, so ``Readme.md`` blocks ``readme``).
        """
        path = self.server.folder / (node.id + ".md")
        text = serialize_node(node)
        # a new hidden file under a random name, not *.md (so readers never pick it up) and not a name
        # that a cloned repository could have planted a symlink at: the text never goes through one.
        # 0o666 before the umask, as a plain open(path, "w") would give
        fd, tmp = safeio.create_temp(path, 0o666)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(text.encode("utf-8"))
            # the mtime of the inode we wrote, taken before it gets its final name: an external edit
            # landing after the rename must not be mistaken for ours (the client would then overwrite it)
            mtime = os.stat(tmp).st_mtime
            if create:
                os.link(tmp, str(path))  # fails if the name exists, unlike a rename
            else:
                os.replace(tmp, str(path))
        finally:
            try:
                os.unlink(tmp)  # gone after a rename; the extra name after a link; leftovers on failure
            except FileNotFoundError:
                pass
        saved = parse_node(node.id, text)
        saved.mtime = mtime
        return saved

    # -- responses --

    def _send_json(self, status: int, payload: object, headers: Optional[Dict[str, str]] = None) -> None:
        data = json.dumps(payload).encode("utf-8")
        self._send(status, data, "application/json; charset=utf-8", headers)

    def _send(self, status: int, data: bytes, content_type: str, headers: Optional[Dict[str, str]] = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def end_headers(self) -> None:
        # on every response, including the stdlib's own error pages: the app must never be framed
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
        super().end_headers()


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
