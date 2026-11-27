import http.client
import io
import json
import os
import threading
import unittest
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple
from urllib.parse import urlsplit

import ideamap
from ideamap_lib.nodes import Node, serialize_node
from ideamap_lib.server import create_server

EXAMPLE = Path(__file__).resolve().parent.parent / "examples" / "visual-id"
RESEARCH_DEMO = Path(__file__).resolve().parent.parent / "examples" / "research-demo"


def write_node(
    folder: Path,
    node_id: str,
    *,
    parent: str = "root",
    kind: str = "option",
    status: str = "open",
    title: Optional[str] = None,
    summary: str = "",
    details: str = "",
    notes: str = "",
    created: str = "2026-01-01T00:00:00",
    **extra: str
) -> Path:
    """Write one node file into `folder` (via serialize_node) and return its path."""
    fields = {
        "title": node_id if title is None else title,
        "parent": parent,
        "kind": kind,
        "status": status,
        "summary": summary,
        "created": created,
    }
    fields.update(extra)
    path = Path(folder) / (node_id + ".md")
    path.write_text(serialize_node(Node(node_id, fields, details, notes)), encoding="utf-8")
    return path


def make_basic(tmp: Path) -> Path:
    """Create root, question q1 and options o1/o2 under q1 in `tmp`; return `tmp`."""
    write_node(tmp, "root", parent="", kind="topic")
    write_node(tmp, "q1", kind="question", created="2026-01-01T00:00:01")
    write_node(tmp, "o1", parent="q1", created="2026-01-01T00:00:02")
    write_node(tmp, "o2", parent="q1", created="2026-01-01T00:00:03")
    return Path(tmp)


def symlink_or_skip(target: Any, link: Any) -> None:
    """Make `link` a symlink to `target` (a file or a folder); skip the test where symlinks cannot be made."""
    try:
        os.symlink(str(target), str(link))
    except (OSError, NotImplementedError, AttributeError):
        raise unittest.SkipTest("this platform cannot create symlinks")


def run_main(argv: List[str]) -> Tuple[int, str, str]:
    """Run ``ideamap.main(argv)`` capturing output; return (exit code, stdout, stderr)."""
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = ideamap.main([str(a) for a in argv])
    return code, out.getvalue(), err.getvalue()


@contextmanager
def serving(folder: Path) -> Iterator[str]:
    """Serve `folder` on a free local port in a daemon thread; yield the base URL."""
    server = create_server(Path(folder))
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    try:
        yield "http://127.0.0.1:%d" % server.server_address[1]
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def req_raw(
    base: str,
    method: str,
    path: str,
    body: Any = None,
    headers: Optional[Dict[str, str]] = None,
) -> Tuple[int, Any, bytes]:
    """Send one request with exactly this path and these headers; return (status, headers, body bytes).

    Uses ``http.client`` so the path is not normalized and a ``Host`` in `headers`
    replaces the default. `body` (anything JSON-serializable) is sent as JSON.
    """
    all_headers = dict(headers or {})
    payload = None
    if body is not None:
        payload = json.dumps(body).encode("utf-8")
        all_headers.setdefault("Content-Type", "application/json")
    netloc = urlsplit(base).netloc
    conn = http.client.HTTPConnection(netloc, timeout=10)
    try:
        conn.request(method, path, body=payload, headers=all_headers)
        resp = conn.getresponse()
        return resp.status, resp.headers, resp.read()
    finally:
        conn.close()


def req(
    base: str,
    method: str,
    path: str,
    body: Any = None,
    headers: Optional[Dict[str, str]] = None,
) -> Tuple[int, Any]:
    """Like `req_raw`, but return (status, parsed JSON for JSON responses, else text)."""
    status, resp_headers, raw = req_raw(base, method, path, body, headers)
    text = raw.decode("utf-8")
    if resp_headers.get_content_type() == "application/json":
        return status, json.loads(text)
    return status, text
