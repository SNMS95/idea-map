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

from ideamap_lib import state
from ideamap_lib.nodes import NoRootError
from ideamap_lib import server as server_module
from ideamap_lib.server import create_server, plugin_dir, project_dir
from tests.helpers import make_basic, req, req_raw, serving, symlink_or_skip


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


class NodesFocusAndProjectTests(unittest.TestCase):
    """The two keys `GET /api/nodes` gained besides the nodes: `focus` and `project`."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(os.path.realpath(tmp.name))  # what the server resolves the folder to
        patcher = mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": str(self.root / "state")})
        patcher.start()
        self.addCleanup(patcher.stop)

    def brainstorm(self, *parts: str) -> Path:
        folder = self.root.joinpath(*parts)
        folder.mkdir(parents=True)
        return make_basic(folder)

    def listing(self, folder: Path) -> dict:
        with serving(folder) as base:
            status, body = req(base, "GET", "/api/nodes")
        self.assertEqual(status, 200)
        return body

    def test_the_response_has_exactly_the_old_keys_and_the_new_ones(self):
        body = self.listing(self.brainstorm("my-brainstorm"))
        self.assertEqual(sorted(body), ["focus", "nodes", "pages", "pluginDir", "project", "slug", "warnings"])
        self.assertEqual((body["focus"], body["project"]), (None, None))

    def test_project_is_the_grandparent_only_for_brainstorms_slug_folders(self):
        for parts, expected in (  # each case has a project folder of its own: they are made one after the other
            (("p1", "brainstorms", "demo"), self.root / "p1"),
            (("brainstorms", "demo-2"), self.root),
            (("a b", "brainstorms", "x"), self.root / "a b"),  # spaces and the like are fine: it is only shown
            (("p4", "brainstorms"), None),  # the folder is "brainstorms" itself
            (("p5", "stuff", "demo"), None),  # not under brainstorms
            (("p6", "Brainstorms", "demo"), None),
            (("p7", "brainstorms", "My Ideas"), None),  # not a slug
            (("p8", "brainstorms", "Demo"), None),
            (("p9", "brainstorms", "demo", "deeper"), None),  # brainstorms is the grandparent, not the parent
            (("loose-brainstorm",), None),
        ):
            with self.subTest(parts=parts):
                body = self.listing(self.brainstorm(*parts))
                self.assertEqual(body["project"], None if expected is None else str(expected))

    def test_the_project_follows_the_real_folder_not_the_spelling(self):
        real = self.brainstorm("proj", "brainstorms", "demo")
        link = self.root / "shortcut"
        symlink_or_skip(real, link)
        self.assertEqual(self.listing(link)["project"], str(self.root / "proj"))
        elsewhere = self.brainstorm("elsewhere", "somewhere")  # a folder in a project that is only linked to
        symlink_or_skip(elsewhere, self.root / "proj" / "brainstorms" / "linked")
        self.assertIsNone(self.listing(self.root / "proj" / "brainstorms" / "linked")["project"])

    def test_the_slug_and_the_project_both_come_from_the_real_folder(self):
        # the app's starter prompt names brainstorms/<slug> and its command cds to <project>: they must agree
        real = self.brainstorm("x", "brainstorms", "bar")
        (self.root / "proj" / "brainstorms").mkdir(parents=True)
        link = self.root / "proj" / "brainstorms" / "foo"
        symlink_or_skip(real, link)
        body = self.listing(link)
        self.assertEqual((body["project"], body["slug"]), (str(self.root / "x"), "bar"))
        plain = self.listing(self.brainstorm("p2", "brainstorms", "plain"))
        self.assertEqual((plain["project"], plain["slug"]), (str(self.root / "p2"), "plain"))
        loose = self.listing(self.brainstorm("loose-one"))  # no project: the slug is still the folder's name
        self.assertEqual((loose["project"], loose["slug"]), (None, "loose-one"))

    def test_a_project_path_that_is_not_one_plain_line_gives_null(self):
        try:
            folder = self.brainstorm("pro\nject", "brainstorms", "demo")
        except (OSError, ValueError):
            raise unittest.SkipTest("this filesystem has no file names with a line break")
        self.assertIsNone(self.listing(folder)["project"])

    def test_focus_is_the_stored_id_while_its_node_exists(self):
        folder = self.brainstorm("my-brainstorm")
        self.assertTrue(state.write_focus(folder, "o2"))
        self.assertEqual(self.listing(folder)["focus"], "o2")
        self.assertTrue(state.write_focus(folder, "gone"))  # no such node
        self.assertIsNone(self.listing(folder)["focus"])

    def test_get_nodes_reads_the_focus_once_and_never_writes_it(self):
        folder = self.brainstorm("my-brainstorm")
        self.assertTrue(state.write_focus(folder, "o2"))
        with serving(folder) as base, \
                mock.patch.object(state, "read_focus", wraps=state.read_focus) as read, \
                mock.patch.object(state, "write_focus") as write, \
                mock.patch.object(state, "clear_focus") as clear:
            for _ in range(3):
                self.assertEqual(req(base, "GET", "/api/nodes")[1]["focus"], "o2")
        self.assertEqual(read.call_count, 3)
        write.assert_not_called()
        clear.assert_not_called()

    def test_unusable_state_means_no_focus_not_an_error(self):
        folder = self.brainstorm("my-brainstorm")
        plain = self.root / "plain-file"
        plain.write_bytes(b"x")
        with mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": str(plain)}):
            body = self.listing(folder)
        self.assertEqual((body["focus"], len(body["nodes"])), (None, 4))


class PageRouteTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.folder = self.root / "bs"
        self.folder.mkdir()
        make_basic(self.folder)
        cm = serving(self.folder)
        self.base = cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def write_page(self, node_id, text):
        (self.folder / "pages").mkdir(exist_ok=True)
        (self.folder / "pages" / (node_id + ".html")).write_text(text, encoding="utf-8")

    def test_every_idea_has_a_page_built_fresh_on_each_request(self):
        from ideamap_lib import history

        status, headers, raw = req_raw(self.base, "GET", "/page/o1")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "text/html; charset=utf-8")
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertIn("no full write-up yet", raw.decode("utf-8"))
        self.write_page("o1", "<!-- written 2026-12-16T10:00:00 -->\n<h2>In short</h2><p>It works.</p>")
        history.append_entry(self.folder, "o1", "ran the toy", commit="")
        text = req_raw(self.base, "GET", "/page/o1?x=1")[2].decode("utf-8")
        self.assertIn("<h2>In short</h2><p>It works.</p>", text)
        self.assertIn("ran the toy", text)
        self.assertNotIn("no full write-up yet", text)

    def test_a_page_may_not_run_load_or_frame_anything(self):
        self.write_page("o1", "<script>alert(1)</script><img src=x onerror=alert(1)>")
        _, headers, raw = req_raw(self.base, "GET", "/page/o1")
        policies = headers.get_all("Content-Security-Policy")
        self.assertIn(
            "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; "
            "img-src data:; form-action 'none'; base-uri 'none'", policies)
        self.assertTrue(any("frame-ancestors 'none'" in policy for policy in policies))
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        self.assertNotIn(b"alert(1)", raw)
        # the app itself runs scripts: it must not get the pages' policy
        self.assertNotIn("sandbox", " ".join(req_raw(self.base, "GET", "/")[1].get_all("Content-Security-Policy")))

    def test_unknown_idea_is_404_and_invalid_ids_are_400(self):
        self.write_page("ghost", "<p>planted</p>")
        for missing in ("nope", "ghost", "a" * 64):  # a page file is not an idea
            self.assertEqual(req(self.base, "GET", "/page/" + missing)[0], 404)
        for bad in ("", "../o1", "..%2fo1", "O1", "o1.html", "o1.md", "a%20b", "x/y", "a" * 65, "%2e%2e", "o1/"):
            with self.subTest(id=bad):
                status, body = req(self.base, "GET", "/page/" + bad)
                self.assertEqual(status, 400, bad)
                self.assertIn("error", body)

    def test_the_route_is_read_only_and_guarded(self):
        port = self.base.rsplit(":", 1)[1]
        for method in ("POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"):
            status, headers, _ = req_raw(self.base, method, "/page/o1")
            self.assertEqual(status, 405, method)
            self.assertEqual(headers["Allow"], "GET", method)
        for host in ("evil.example", "127.0.0.1", "evil.example:" + port):
            self.assertEqual(req(self.base, "GET", "/page/o1", headers={"Host": host})[0], 403, host)
        for origin in ("http://evil.example", "null", "https://127.0.0.1:" + port):
            self.assertEqual(req(self.base, "GET", "/page/o1", headers={"Origin": origin})[0], 403, origin)
        self.assertEqual(get_without_host(self.base, "/page/o1"), 403)
        self.assertEqual(sorted(p.name for p in self.folder.iterdir()), ["o1.md", "o2.md", "q1.md", "root.md"])

    def test_symlinked_pages_and_history_are_not_followed(self):
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        (elsewhere / "o1.md").write_text("- 2026-01-01 10:00 \u00b7 c \u00b7 planted\n", encoding="utf-8")
        (elsewhere / "o1.html").write_text("<p>planted</p>", encoding="utf-8")
        symlink_or_skip(elsewhere, self.folder / "history")
        symlink_or_skip(elsewhere, self.folder / "pages")
        status, _, raw = req_raw(self.base, "GET", "/page/o1")
        self.assertEqual(status, 200)
        self.assertNotIn(b"planted", raw)

    def test_the_node_list_says_which_ideas_have_a_write_up(self):
        self.assertEqual(req(self.base, "GET", "/api/nodes")[1]["pages"], {})
        self.write_page("o1", "<!-- written 2026-12-16T10:00:00 -->\n<p>a</p>")
        self.write_page("ghost", "<p>a</p>")
        self.assertEqual(req(self.base, "GET", "/api/nodes")[1]["pages"], {"o1": "2026-12-16T10:00:00"})

    def test_the_old_history_route_is_gone(self):
        self.assertEqual(req(self.base, "GET", "/api/history/o1")[0], 404)


class ExportRouteTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.folder = make_basic(Path(tempfile.mkdtemp(prefix="my-map-", dir=tmp.name)).rename(self.root / "my-map"))
        (self.folder / "pages").mkdir()
        (self.folder / "pages" / "o1.html").write_text("<p>full</p>", encoding="utf-8")
        cm = serving(self.folder)
        self.base = cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def test_it_is_the_file_the_export_command_writes_as_a_download(self):
        from ideamap_lib.share import export_folder

        status, headers, raw = req_raw(self.base, "GET", "/api/export")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "text/html; charset=utf-8")
        self.assertEqual(headers["Content-Disposition"], 'attachment; filename="my-map.html"')
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(raw, export_folder(self.folder, self.root / "cli.html").read_bytes())
        self.assertIn(b"full", raw)

    def test_a_map_that_cannot_be_exported_says_why(self):
        with mock.patch("ideamap_lib.share.MAX_NODES", 3):
            status, body = req(self.base, "GET", "/api/export")
        self.assertEqual((status, body["error"]), (500, "more than 3 ideas: too many to share as one file"))

    def test_it_is_guarded_and_read_only(self):
        self.assertEqual(req(self.base, "GET", "/api/export", headers={"Host": "evil.example"})[0], 403)
        self.assertEqual(req(self.base, "GET", "/api/export", headers={"Origin": "null"})[0], 403)
        self.assertEqual(req(self.base, "POST", "/api/export", body={})[0], 405)


class ProjectDirTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(os.path.realpath(tmp.name))

    def folder(self, *parts: str) -> Path:
        folder = self.root.joinpath(*parts)
        folder.mkdir(parents=True)
        return folder

    def test_the_grandparent_of_a_brainstorms_slug_folder(self):
        self.assertEqual(project_dir(self.folder("proj", "brainstorms", "demo")), str(self.root / "proj"))
        self.assertEqual(project_dir(self.folder("a-b_c", "brainstorms", "x-1")), str(self.root / "a-b_c"))
        self.assertEqual(project_dir(self.folder("brainstorms", "brainstorms")), str(self.root))  # a brainstorm named so

    def test_none_everywhere_else(self):
        for parts in (("proj", "brainstorms"), ("proj", "ideas", "demo"), ("proj", "brainstorms", "My Ideas"),
                      ("proj", "brainstorms", "Demo"), ("proj", "brainstorms", "caf\u00e9"), ("demo",),
                      ("proj", "brainstorms", "demo", "x")):
            with self.subTest(parts=parts):
                self.assertIsNone(project_dir(self.folder(*parts)))

    def test_relative_spellings_and_symlinks_are_resolved_first(self):
        folder = self.folder("proj", "brainstorms", "demo")
        previous = os.getcwd()
        self.addCleanup(os.chdir, previous)
        os.chdir(str(folder))
        for given in (".", "..%s%s" % (os.sep, "demo"), Path(".")):
            self.assertEqual(project_dir(given), str(self.root / "proj"), given)
        link = self.root / "link"
        symlink_or_skip(folder, link)
        self.assertEqual(project_dir(link), str(self.root / "proj"))
        self.assertEqual(project_dir(str(folder)), str(self.root / "proj"))  # a str is as good as a Path

    def test_a_path_with_characters_that_are_not_printable_gives_none(self):
        # a fake realpath, so that the test does not depend on what the filesystem lets a file be called
        for bad in ("\n", "\r", "\t", "\x1b", "\x7f", "\u0085", "\u2028", "\u2029", "\u202e", "\u200b",
                    "\udcff"):
            with self.subTest(char=bad):
                fake = os.sep.join(["", "tmp", "pro%sject" % bad, "brainstorms", "demo"])
                with mock.patch("os.path.realpath", return_value=fake):
                    self.assertIsNone(project_dir(Path("ignored")))
        fine = os.sep.join(["", "tmp", "pro ject", "brainstorms", "demo"])
        with mock.patch("os.path.realpath", return_value=fine):
            self.assertEqual(project_dir(Path("ignored")), os.sep.join(["", "tmp", "pro ject"]))

    def test_a_project_that_would_be_the_filesystem_root_gives_none(self):
        # <root>/brainstorms/<slug>: the "project" would be the whole disk, never a sensible place to start in
        for fake in (os.sep.join(["", "brainstorms", "demo"]), os.sep + os.sep.join(["", "brainstorms", "demo"])):
            with self.subTest(fake=fake), mock.patch("os.path.realpath", return_value=fake):
                self.assertIsNone(project_dir(Path("ignored")))
        one_down = os.sep.join(["", "p", "brainstorms", "demo"])
        with mock.patch("os.path.realpath", return_value=one_down):
            self.assertEqual(project_dir(Path("ignored")), os.sep + "p")

    def test_a_folder_that_cannot_be_resolved_gives_none(self):
        for error in (OSError("boom"), ValueError("embedded null byte")):
            with mock.patch("os.path.realpath", side_effect=error):
                self.assertIsNone(project_dir(Path("x")))


REPO_ROOT = Path(__file__).resolve().parents[1]


class PluginDirTests(unittest.TestCase):
    """`pluginDir` in `GET /api/nodes`: the plugin this app belongs to, for `claude --plugin-dir` and the install command."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(os.path.realpath(tmp.name))

    def app_copy(self, root: Path, manifest: str = "file") -> Path:
        """A stand-in for the app at ``<root>/skills/ideamap/app``, with `.claude-plugin/plugin.json` as asked."""
        app = root / "skills" / "ideamap" / "app"
        app.mkdir(parents=True)
        meta = root / ".claude-plugin"
        meta.mkdir()
        target = meta / "plugin.json"
        if manifest == "file":
            target.write_text('{"name": "ideamap"}', encoding="utf-8")
        elif manifest == "dir":
            target.mkdir()
        elif manifest == "symlink":
            real = root / "elsewhere.json"
            real.write_text('{"name": "ideamap"}', encoding="utf-8")
            symlink_or_skip(real, target)
        return app

    def test_the_repository_layout_gives_the_repository_root(self):
        self.assertTrue((REPO_ROOT / ".claude-plugin" / "plugin.json").is_file())
        self.assertEqual(plugin_dir(), str(REPO_ROOT))
        folder = self.root / "proj" / "brainstorms" / "demo"
        folder.mkdir(parents=True)
        make_basic(folder)
        with mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": str(self.root / "state")}), serving(folder) as base:
            status, body = req(base, "GET", "/api/nodes")
        self.assertEqual((status, body["pluginDir"]), (200, str(REPO_ROOT)))

    def test_a_copy_of_the_app_with_a_manifest_gives_its_root(self):
        root = self.root / "my plugin's copy"
        self.assertEqual(plugin_dir(self.app_copy(root)), str(root))

    def test_a_copy_of_the_app_without_a_regular_manifest_gives_none(self):
        for i, manifest in enumerate(("none", "dir", "symlink")):
            with self.subTest(manifest=manifest):
                self.assertIsNone(plugin_dir(self.app_copy(self.root / str(i), manifest)))
        # a copied plain skill (~/.claude/skills/ideamap/app): the folder two levels up is no plugin
        plain = self.root / "home" / ".claude" / "skills" / "ideamap" / "app"
        plain.mkdir(parents=True)
        self.assertIsNone(plugin_dir(plain))
        # the app not under a skills folder
        loose = self.root / "loose" / "ideamap" / "app"
        loose.mkdir(parents=True)
        (self.root / "loose" / ".claude-plugin").mkdir()
        (self.root / "loose" / ".claude-plugin" / "plugin.json").write_text("{}", encoding="utf-8")
        self.assertIsNone(plugin_dir(loose))

    def test_a_server_whose_app_has_no_plugin_answers_null(self):
        folder = self.root / "proj" / "brainstorms" / "demo"
        folder.mkdir(parents=True)
        make_basic(folder)
        bare = self.root / "bare" / "skills" / "ideamap" / "app"
        bare.mkdir(parents=True)
        with mock.patch.object(server_module, "APP_DIR", bare), \
                mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": str(self.root / "state")}), serving(folder) as base:
            status, body = req(base, "GET", "/api/nodes")
        self.assertEqual((status, body["pluginDir"]), (200, None))

    def test_a_root_that_is_not_one_plain_absolute_line_gives_none(self):
        for bad in ("\n", "\r", "\t", "\x1b", "\x7f", "\u0085", "\u2028", "\u202e", "\u2066", "\u200b", "\udcff"):
            with self.subTest(char=bad):
                try:
                    app = self.app_copy(self.root / ("pl%sug" % bad))
                except (OSError, ValueError, UnicodeEncodeError):
                    # the filesystem refuses the name: check the path test alone, on a made-up path
                    fake = Path(os.sep.join(["", "tmp", "pl%sug" % bad, "skills", "ideamap", "app"]))
                    with mock.patch("os.lstat", return_value=os.lstat(str(REPO_ROOT / ".claude-plugin" / "plugin.json"))):
                        self.assertIsNone(plugin_dir(fake))
                    continue
                self.assertIsNone(plugin_dir(app))
        # relative: never a path to hand to `claude --plugin-dir`
        self.assertIsNone(plugin_dir(Path("skills") / "ideamap" / "app"))
        self.assertIsNone(plugin_dir(Path("app")))
        # the filesystem root
        with mock.patch("os.lstat", return_value=os.lstat(str(REPO_ROOT / ".claude-plugin" / "plugin.json"))):
            self.assertIsNone(plugin_dir(Path(os.sep.join(["", "skills", "ideamap", "app"]))))

    def test_a_manifest_two_levels_up_without_a_skills_folder_gives_none(self):
        # <root>/.claude-plugin/plugin.json is there, but the app is at <root>/notskills/ideamap/app
        root = self.root / "r"
        app = root / "notskills" / "ideamap" / "app"
        app.mkdir(parents=True)
        (root / ".claude-plugin").mkdir()
        (root / ".claude-plugin" / "plugin.json").write_text('{"name": "ideamap"}', encoding="utf-8")
        self.assertIsNone(plugin_dir(app))
        self.assertEqual(plugin_dir(self.app_copy(self.root / "ok")), str(self.root / "ok"))  # the same with skills/

    def test_a_symlinked_claude_plugin_folder_gives_none(self):
        root = self.root / "p"
        app = root / "skills" / "ideamap" / "app"
        app.mkdir(parents=True)
        real = self.root / "real-meta"
        real.mkdir()
        (real / "plugin.json").write_text('{"name": "ideamap"}', encoding="utf-8")
        symlink_or_skip(real, root / ".claude-plugin")
        self.assertIsNone(plugin_dir(app))

    def test_an_installed_copy_gives_none(self):
        # Claude Code runs an installed plugin from <config>/plugins/cache/<marketplace>/<plugin>/<version> (and keeps
        # marketplaces under <config>/plugins/marketplaces/): the plugin is installed, so no --plugin-dir and no
        # install note, whose command would re-point the user's marketplace at that copy
        for parts in ((".claude", "plugins", "cache", "ideamap", "ideamap", "0.1.0"),
                      (".claude", "plugins", "marketplaces", "x"),
                      ("cfg", "Plugins", "Cache", "ideamap", "ideamap", "1.2.3"),  # macOS: case-insensitive names
                      ("a", "plugins", "cache")):
            with self.subTest(parts=parts):
                self.assertIsNone(plugin_dir(self.app_copy(self.root.joinpath(*parts))))
        # the words alone, elsewhere in a path, are fine
        for parts in (("cache", "repo"), ("plugins", "repo"), ("marketplaces", "plugins", "x"), ("my plugins cache", "r"),
                      ("plugins", "caches", "r")):
            with self.subTest(parts=parts):
                root = self.root.joinpath(*parts)
                self.assertEqual(plugin_dir(self.app_copy(root)), str(root))

    def test_an_lstat_failure_gives_none(self):
        app = self.app_copy(self.root / "p")
        for error in (OSError("boom"), ValueError("embedded null byte")):
            with mock.patch("os.lstat", side_effect=error):
                self.assertIsNone(plugin_dir(app))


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
