import http.client
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

from ideamap_lib.nodes import NoRootError
from ideamap_lib.server import create_server
from tests.helpers import make_basic, req, req_raw, serving


def get_without_host(base: str, path: str) -> int:
    """GET with no Host header at all (http.client normally always sends one); return the status."""
    conn = http.client.HTTPConnection(urlsplit(base).netloc, timeout=10)
    try:
        conn.putrequest("GET", path, skip_host=True)
        conn.endheaders()
        return conn.getresponse().status
    finally:
        conn.close()


class ServerReadTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        folder = Path(tmp.name) / "my-brainstorm"  # the folder name is the slug
        folder.mkdir()
        self.folder = make_basic(folder)

    def serve(self):
        cm = serving(self.folder)
        base = cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)
        return base

    def test_get_nodes_lists_all_with_mtime_and_slug(self):
        base = self.serve()
        status, body = req(base, "GET", "/api/nodes")
        self.assertEqual(status, 200)
        self.assertEqual(body["slug"], "my-brainstorm")
        self.assertEqual(sorted(n["id"] for n in body["nodes"]), ["o1", "o2", "q1", "root"])
        self.assertTrue(all(n["mtime"] > 0 for n in body["nodes"]))
        self.assertEqual(body["warnings"], [])

    def test_slug_is_the_directory_name_when_the_folder_is_given_as_dot(self):
        previous = os.getcwd()
        self.addCleanup(os.chdir, previous)
        os.chdir(str(self.folder))
        for given in (".", "..%s%s" % (os.sep, self.folder.name), "%s%s." % (os.curdir, os.sep)):
            with self.subTest(folder=given), serving(Path(given)) as base:
                status, body = req(base, "GET", "/api/nodes")
                self.assertEqual((status, body["slug"]), (200, "my-brainstorm"))

    def test_export_default_name_is_the_directory_name_when_the_folder_is_given_as_dot(self):
        from ideamap_lib.share import export_folder  # the other place a slug comes from the folder name

        previous = os.getcwd()
        self.addCleanup(os.chdir, previous)
        os.chdir(str(self.folder))
        self.assertEqual(export_folder(Path(".")), Path("my-brainstorm.html"))

    def test_get_nodes_is_not_cacheable(self):
        base = self.serve()
        status, headers, _ = req_raw(base, "GET", "/api/nodes")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["Content-Type"], "application/json; charset=utf-8")

    def test_get_nodes_reports_skipped_files_as_warnings(self):
        (self.folder / "Bad Name.md").write_text("---\ntitle: x\n---\n", encoding="utf-8")
        base = self.serve()
        status, body = req(base, "GET", "/api/nodes")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["nodes"]), 4)
        self.assertEqual(len(body["warnings"]), 1)
        self.assertIn("Bad Name.md", body["warnings"][0])

    def test_partial_file_is_skipped_not_fatal(self):
        (self.folder / "half.md").write_text("---\ntitle: x", encoding="utf-8")
        base = self.serve()
        status, body = req(base, "GET", "/api/nodes")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["nodes"]), 4)
        self.assertEqual(len(body["warnings"]), 1)
        self.assertIn("half.md", body["warnings"][0])

    def test_nodes_reflect_files_on_every_request(self):
        base = self.serve()
        self.assertEqual(len(req(base, "GET", "/api/nodes")[1]["nodes"]), 4)
        (self.folder / "o3.md").write_text("---\nid: o3\nparent: q1\n---\n", encoding="utf-8")
        self.assertEqual(len(req(base, "GET", "/api/nodes")[1]["nodes"]), 5)

    def test_root_serves_index_html(self):
        base = self.serve()
        for path in ("/", "/index.html"):
            status, headers, raw = req_raw(base, "GET", path)
            self.assertEqual(status, 200, path)
            self.assertEqual(headers["Content-Type"], "text/html; charset=utf-8")
            self.assertEqual(int(headers["Content-Length"]), len(raw))
            self.assertIn("ideamap-data", raw.decode("utf-8"))
        status, text = req(base, "GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("ideamap-data", text)

    def test_query_string_is_ignored_for_routing(self):
        base = self.serve()
        self.assertEqual(req(base, "GET", "/api/nodes?x=1")[0], 200)
        self.assertEqual(req(base, "GET", "/index.html?x=1")[0], 200)

    def test_static_traversal_and_other_files_404(self):
        base = self.serve()
        for path in (
            "/../ideamap.py",
            "/%2e%2e/ideamap.py",
            "/ideamap.py",
            "/vendor/../ideamap.py",
            "/ideamap_lib/server.py",
            "/vendor/nope.js",
            "/nope.css",
            "/api/nope",
        ):
            status, body = req(base, "GET", path)
            self.assertEqual(status, 404, path)
            self.assertIn("error", body, path)

    def test_foreign_host_rejected(self):
        base = self.serve()
        status, body = req(base, "GET", "/api/nodes", headers={"Host": "evil.example"})
        self.assertEqual(status, 403)
        self.assertIn("error", body)

    def test_host_must_carry_the_servers_port(self):
        base = self.serve()
        port = base.rsplit(":", 1)[1]
        self.assertEqual(req(base, "GET", "/api/nodes", headers={"Host": "localhost:" + port})[0], 200)
        for host in ("127.0.0.1", "localhost", "127.0.0.1:1", "evil.example:" + port):
            status, _ = req(base, "GET", "/api/nodes", headers={"Host": host})
            self.assertEqual(status, 403, host)

    def test_foreign_origin_rejected(self):
        base = self.serve()
        status, body = req(base, "GET", "/api/nodes", headers={"Origin": "http://evil.example"})
        self.assertEqual(status, 403)
        self.assertIn("error", body)
        for origin in ("null", "", "https://127.0.0.1:" + base.rsplit(":", 1)[1], base + ".evil.example"):
            status, _ = req(base, "GET", "/api/nodes", headers={"Origin": origin})
            self.assertEqual(status, 403, origin)

    def test_localhost_origin_allowed(self):
        base = self.serve()
        port = base.rsplit(":", 1)[1]
        for origin in ("http://localhost:" + port, "http://127.0.0.1:" + port):
            status, _ = req(base, "GET", "/api/nodes", headers={"Origin": origin})
            self.assertEqual(status, 200, origin)

    def test_guards_apply_to_static_files_and_unknown_paths(self):
        base = self.serve()
        for path in ("/", "/index.html", "/ideamap.py", "/nope"):
            self.assertEqual(req(base, "GET", path, headers={"Host": "evil.example"})[0], 403, path)
            self.assertEqual(req(base, "GET", path, headers={"Origin": "http://evil.example"})[0], 403, path)

    def test_host_is_checked_before_origin(self):
        base = self.serve()
        headers = {"Host": "evil.example", "Origin": "http://127.0.0.1:" + base.rsplit(":", 1)[1]}
        self.assertEqual(req(base, "GET", "/api/nodes", headers=headers)[0], 403)

    def test_guards_apply_to_every_method(self):
        base = self.serve()
        for method in ("POST", "PUT", "DELETE"):
            status, _ = req(base, method, "/api/nodes", body={}, headers={"Origin": "http://evil.example"})
            self.assertEqual(status, 403, method)

    def test_missing_and_empty_host_rejected(self):
        base = self.serve()
        self.assertEqual(get_without_host(base, "/api/nodes"), 403)
        self.assertEqual(get_without_host(base, "/"), 403)
        status, body = req(base, "GET", "/api/nodes", headers={"Host": ""})
        self.assertEqual(status, 403)
        self.assertIn("error", body)

    def test_odd_static_paths_404(self):
        base = self.serve()
        for path in ("/vendor/../index.html", "/%69ndex.html", "/index.html/", "//index.html/", "/vendor/"):
            status, body = req(base, "GET", path)
            self.assertEqual(status, 404, path)
            self.assertIn("error", body, path)

    def test_malformed_request_target_is_400_json(self):
        base = self.serve()
        host = urlsplit(base).netloc
        err = io.StringIO()
        with redirect_stderr(err):
            status, body = req(base, "GET", "http://[/api/nodes", headers={"Host": host})
        self.assertEqual(status, 400)
        self.assertIn("error", body)
        self.assertEqual(err.getvalue(), "")
        self.assertEqual(req(base, "GET", "/api/nodes")[0], 200)  # and the server is still fine

    def test_malformed_request_target_is_guarded_first(self):
        base = self.serve()
        status, _ = req(base, "GET", "http://[/api/nodes", headers={"Host": "evil.example"})
        self.assertEqual(status, 403)

    def test_unexpected_exception_is_500_without_details(self):
        base = self.serve()
        err = io.StringIO()
        with mock.patch("ideamap_lib.server.load_folder", side_effect=RuntimeError("boom /secret/path")):
            with redirect_stderr(err):
                status, headers, raw = req_raw(base, "GET", "/api/nodes")
        self.assertEqual(status, 500)
        self.assertEqual(headers["Content-Type"], "application/json; charset=utf-8")
        self.assertEqual(json.loads(raw.decode("utf-8")), {"error": "internal error"})
        self.assertEqual(err.getvalue(), "")
        self.assertEqual(req(base, "GET", "/api/nodes")[0], 200)

    def test_connection_errors_print_nothing(self):
        server = create_server(self.folder)
        self.addCleanup(server.server_close)
        err = io.StringIO()
        with redirect_stderr(err):
            try:
                raise RuntimeError("boom")
            except RuntimeError:
                server.handle_error(None, ("127.0.0.1", 1))
        self.assertEqual(err.getvalue(), "")

    def test_head_options_patch_are_guarded_then_405(self):
        base = self.serve()
        for method in ("HEAD", "OPTIONS", "PATCH"):
            for path in ("/api/nodes", "/", "/nope"):
                status, _, _ = req_raw(base, method, path, headers={"Host": "evil.example"})
                self.assertEqual(status, 403, (method, path))
                origin = {"Origin": "http://evil.example"}
                self.assertEqual(req_raw(base, method, path, headers=origin)[0], 403, (method, path))
            status, headers, raw = req_raw(base, method, "/api/nodes")
            self.assertEqual(status, 405, method)
            self.assertEqual(headers["Content-Type"], "application/json; charset=utf-8")
            self.assertEqual(headers["Allow"], "GET, PUT, POST, DELETE")
            if method != "HEAD":  # a HEAD response carries headers only
                self.assertIn("error", json.loads(raw.decode("utf-8")))
            else:
                self.assertEqual(raw, b"")

    def test_security_headers_on_every_response(self):
        base = self.serve()
        cases = (
            (200, "GET", "/api/nodes", {}),
            (200, "GET", "/", {}),
            (404, "GET", "/nope", {}),
            (403, "GET", "/api/nodes", {"Host": "evil.example"}),
            (405, "OPTIONS", "/api/nodes", {}),
            (415, "POST", "/api/nodes", {"Content-Type": "text/plain"}),
        )
        for expected, method, path, headers in cases:
            status, resp_headers, _ = req_raw(base, method, path, body={} if method == "POST" else None, headers=headers)
            self.assertEqual(status, expected, (method, path))
            self.assertEqual(resp_headers["X-Frame-Options"], "DENY", (method, path))
            self.assertEqual(resp_headers["Content-Security-Policy"], "frame-ancestors 'none'", (method, path))

    def test_requests_are_not_logged_to_stderr(self):
        base = self.serve()
        err = io.StringIO()
        with redirect_stderr(err):
            req(base, "GET", "/api/nodes")
            req(base, "GET", "/nope")
            req(base, "GET", "/", headers={"Host": "evil.example"})
        self.assertEqual(err.getvalue(), "")


class CreateServerTests(unittest.TestCase):
    def test_create_server_without_root_raises(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(NoRootError):
                create_server(Path(tmp))

    def test_create_server_exposes_folder_lock_and_real_port(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = make_basic(Path(tmp))
            server = create_server(folder)
            try:
                self.assertEqual(server.folder, folder)
                self.assertGreater(server.server_address[1], 0)
                self.assertEqual(server.server_address[0], "127.0.0.1")
                self.assertTrue(hasattr(server.write_lock, "acquire"))
            finally:
                server.server_close()


if __name__ == "__main__":
    unittest.main()
