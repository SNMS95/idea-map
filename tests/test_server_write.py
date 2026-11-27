import http.client
import json
import os
import stat
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List
from unittest import mock
from urllib.parse import urlsplit

from ideamap_lib import state
from ideamap_lib.activity import log_event, pending_changes, printable_path
from ideamap_lib.server import MAX_BODY, create_server
from tests.helpers import make_basic, req, req_raw, run_main, serving, symlink_or_skip, write_node

HAND_WRITTEN = """\
---
id: x
mood: calm
title: X
parent: q1
rating: 5
kind: option
status: open
summary:
created: 2026-01-01T00:00:00
---
Some details

## Notes
mine
"""


def send_bytes(base: str, method: str, path: str, data: bytes, content_type: str = "application/json"):
    """Send `data` verbatim as the request body; return (status, parsed JSON)."""
    conn = http.client.HTTPConnection(urlsplit(base).netloc, timeout=10)
    try:
        conn.request(method, path, body=data, headers={"Content-Type": content_type})
        resp = conn.getresponse()
        return resp.status, json.loads(resp.read().decode("utf-8"))
    finally:
        conn.close()


class WriteApiTestCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = make_basic(Path(tmp.name))
        cm = serving(self.folder)
        self.base = cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def path(self, node_id: str) -> Path:
        return self.folder / (node_id + ".md")

    def text(self, node_id: str) -> str:
        return self.path(node_id).read_text(encoding="utf-8")

    def get_node(self, node_id: str) -> Dict[str, Any]:
        status, body = req(self.base, "GET", "/api/nodes")
        self.assertEqual(status, 200)
        return next(n for n in body["nodes"] if n["id"] == node_id)

    def log(self) -> List[Dict[str, str]]:
        log_file = self.folder / ".ideamap-log"
        if not log_file.exists():
            return []
        return [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]

    def age(self, node_id: str, seconds: float = 100.0) -> None:
        """Backdate a file so a later write is visible even on a coarse-mtime filesystem."""
        stat = self.path(node_id).stat()
        os.utime(str(self.path(node_id)), (stat.st_atime - seconds, stat.st_mtime - seconds))

    def md_files(self) -> List[str]:
        return sorted(p.name for p in self.folder.glob("*.md"))


class PutTests(WriteApiTestCase):
    def test_put_updates_file_returns_new_mtime_and_logs(self):
        self.age("o1")
        node = self.get_node("o1")
        node["fields"]["title"] = "Better title"
        body = {"mtime": node["mtime"], "fields": node["fields"], "details": "Why", "notes": "my note"}
        status, resp = req(self.base, "PUT", "/api/nodes/o1", body)
        self.assertEqual(status, 200)
        self.assertIn("title: Better title\n", self.text("o1"))
        self.assertEqual(resp["id"], "o1")
        self.assertEqual(resp["fields"]["title"], "Better title")
        self.assertEqual((resp["details"], resp["notes"]), ("Why", "my note"))
        self.assertNotEqual(resp["mtime"], node["mtime"])
        self.assertEqual(resp["mtime"], self.path("o1").stat().st_mtime)
        self.assertEqual(self.get_node("o1"), resp)
        last = self.log()[-1]
        self.assertEqual((last["action"], last["id"]), ("updated", "o1"))
        self.assertRegex(last["time"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$")

    def put_like_the_app(self, node_id: str, **changes: str):
        """PUT the node as the app sends it (all fields, details and notes), with `changes` merged into its fields."""
        node = self.get_node(node_id)
        fields = dict(node["fields"], **changes)
        return req(self.base, "PUT", "/api/nodes/" + node_id, {
            "mtime": node["mtime"], "fields": fields, "details": node["details"], "notes": node["notes"]})

    def test_marking_reviewed_writes_the_file_but_is_not_reported_to_claude(self):
        # "Mark reviewed" changes only the `reviewed` stamp: the hook must not make Claude re-read the file for it
        write_node(self.folder, "full", parent="q1", summary="S", details="Details here", notes="Notes here",
                   confidence="low")
        self.age("full")
        before = self.text("full")
        status, resp = self.put_like_the_app("full", reviewed="2026-11-27T10:00:00")  # none before: added
        self.assertEqual(status, 200)
        after = self.text("full")
        self.assertIn("reviewed: 2026-11-27T10:00:00\n", after)
        self.assertEqual(after.replace("reviewed: 2026-11-27T10:00:00\n", ""), before)  # nothing else changed
        self.assertEqual(resp["mtime"], self.path("full").stat().st_mtime)
        self.age("full")
        status, _ = self.put_like_the_app("full", reviewed="2026-11-27T11:00:00")  # a stamp replaced
        self.assertEqual(status, 200)
        self.assertIn("reviewed: 2026-11-27T11:00:00\n", self.text("full"))
        self.assertEqual(self.log(), [])
        self.assertEqual(pending_changes(self.folder), [])
        self.assertEqual(run_main(["changes", self.folder]), (0, "", ""))

    def test_clearing_the_reviewed_stamp_alone_is_not_reported_either(self):
        # the API merges fields, so a client cannot drop the key: the nearest it gets is an empty stamp
        write_node(self.folder, "full", parent="q1", reviewed="2026-11-27T10:00:00")
        self.age("full")
        status, resp = self.put_like_the_app("full", reviewed="")
        self.assertEqual((status, resp["fields"]["reviewed"]), (200, ""))
        self.age("full")
        status, _ = req(self.base, "PUT", "/api/nodes/full", {"mtime": self.get_node("full")["mtime"]})  # no change
        self.assertEqual(status, 200)
        self.assertEqual(self.log(), [])

    def test_a_change_besides_the_reviewed_stamp_is_reported(self):
        cases = (
            {"confidence": "high"},  # what the Confidence field sends: a change of content
            {"reviewed": "2026-11-27T10:00:00", "summary": "new summary"},  # what a full-form save sends
            {"reviewed": "2026-11-27T10:00:00", "status": "chosen"},
            {"reviewed": "2026-11-27T10:00:00", "title": "New title"},
            {"reviewed": "2026-11-27T10:00:00", "mood": "calm"},  # an unknown key
        )
        for i, changes in enumerate(cases):
            with self.subTest(changes=changes):
                self.age("o1")
                status, _ = self.put_like_the_app("o1", **changes)
                self.assertEqual(status, 200)
                self.assertEqual(len(self.log()), i + 1)
                self.assertEqual((self.log()[-1]["action"], self.log()[-1]["id"]), ("updated", "o1"))
        for body in ({"details": "new details"}, {"notes": "new notes"}):
            with self.subTest(body=body):
                self.age("o1")
                node = self.get_node("o1")
                count = len(self.log())
                status, _ = req(self.base, "PUT", "/api/nodes/o1", dict(
                    body, mtime=node["mtime"], fields=dict(node["fields"], reviewed="2026-11-27T12:00:00")))
                self.assertEqual(status, 200)
                self.assertEqual(len(self.log()), count + 1)
        self.assertEqual({e["id"] for e in pending_changes(self.folder)}, {"o1"})

    def test_creating_an_idea_is_still_reported(self):
        status, created = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "New one"})
        self.assertEqual(status, 201)
        self.assertEqual([(e["action"], e["id"]) for e in self.log()], [("created", created["id"])])

    def test_put_with_the_returned_mtime_succeeds_again(self):
        self.age("o1")
        node = self.get_node("o1")
        _, first = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"summary": "one"}})
        status, second = req(self.base, "PUT", "/api/nodes/o1", {"mtime": first["mtime"], "fields": {"summary": "two"}})
        self.assertEqual(status, 200)
        self.assertEqual(second["fields"]["summary"], "two")

    def test_put_stale_mtime_returns_409_and_leaves_file(self):
        node = self.get_node("o1")
        os.utime(str(self.path("o1")), (node["mtime"] + 5, node["mtime"] + 5))  # an external edit
        before = self.text("o1")
        status, body = req(self.base, "PUT", "/api/nodes/o1", {
            "mtime": node["mtime"], "fields": {"title": "mine"}, "details": "mine", "notes": "mine"})
        self.assertEqual(status, 409)
        self.assertIn("error", body)
        self.assertEqual(body["current"]["id"], "o1")
        self.assertEqual(body["current"]["mtime"], node["mtime"] + 5)
        self.assertEqual(body["current"]["fields"]["title"], "o1")
        self.assertEqual(self.text("o1"), before)
        self.assertEqual(self.log(), [])

    def test_put_preserves_unknown_keys_and_order(self):
        self.path("x").write_text(HAND_WRITTEN, encoding="utf-8")
        self.age("x")
        node = self.get_node("x")
        fields = dict(reversed(list(node["fields"].items())))  # the client's key order must not matter
        fields.update({"title": "X2", "rating": "7", "id": "evil", "tags": "a,b"})
        status, resp = req(self.base, "PUT", "/api/nodes/x", {"mtime": node["mtime"], "fields": fields,
                                                              "details": "Some details", "notes": "mine"})
        self.assertEqual(status, 200)
        text = self.text("x")
        keys = [line.split(":")[0] for line in text.split("---\n")[1].splitlines()]
        self.assertEqual(keys, ["id", "mood", "title", "parent", "rating", "kind", "status", "summary",
                                "created", "tags"])
        self.assertIn("mood: calm\n", text)
        self.assertIn("rating: 7\n", text)
        self.assertIn("id: x\n", text)
        self.assertNotIn("evil", text)
        self.assertEqual(resp["id"], "x")
        self.assertEqual(list(resp["fields"]), keys[1:])

    def test_put_without_fields_details_or_notes_keeps_them(self):
        write_node(self.folder, "full", parent="q1", details="Details here", notes="Notes here")
        self.age("full")
        node = self.get_node("full")
        status, resp = req(self.base, "PUT", "/api/nodes/full", {"mtime": node["mtime"]})
        self.assertEqual(status, 200)
        self.assertEqual((resp["details"], resp["notes"]), ("Details here", "Notes here"))
        self.assertEqual(resp["fields"], node["fields"])

    def test_put_collapses_newlines_in_title(self):
        node = self.get_node("o1")
        status, resp = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"title": "a\nb"}})
        self.assertEqual(status, 200)
        self.assertIn("title: a b\n", self.text("o1"))
        self.assertEqual(resp["fields"]["title"], "a b")

    def test_put_rejects_bad_status_bad_slug_and_reparent(self):
        node = self.get_node("o1")
        before = self.text("o1")
        for fields in ({"status": "bogus"}, {"kind": "bogus"}, {"parent": "o2"}, {"parent": ""}):
            status, body = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": fields})
            self.assertEqual(status, 400, fields)
            self.assertIn("error", body)
        for bad_id in ("..%2Fx", "../x", "UPPER", "a.b", ""):
            status, _ = req(self.base, "PUT", "/api/nodes/" + bad_id, {"mtime": 1.0, "fields": {}})
            self.assertEqual(status, 400, bad_id)
        self.assertEqual(self.text("o1"), before)
        self.assertEqual(self.log(), [])

    def test_put_accepts_every_valid_status_and_kind(self):
        for value in ("open", "chosen", "rejected", "parked"):
            node = self.get_node("o1")
            status, resp = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"status": value}})
            self.assertEqual((status, resp["fields"]["status"]), (200, value))

    def test_put_same_parent_is_allowed(self):
        node = self.get_node("o1")
        status, _ = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"parent": "q1"}})
        self.assertEqual(status, 200)

    def test_put_keeps_an_unchanged_hand_edited_status(self):
        write_node(self.folder, "odd", parent="q1", status="decided")
        self.age("odd")
        node = self.get_node("odd")
        status, resp = req(self.base, "PUT", "/api/nodes/odd", {"mtime": node["mtime"], "fields": node["fields"]})
        self.assertEqual(status, 200)
        self.assertEqual(resp["fields"]["status"], "decided")

    def test_put_unknown_id_404(self):
        status, body = req(self.base, "PUT", "/api/nodes/nope", {"mtime": 1.0, "fields": {}})
        self.assertEqual(status, 404)
        self.assertIn("error", body)
        self.assertEqual(req(self.base, "PUT", "/api/nodes/nope", {})[0], 404)
        self.assertNotIn("nope.md", self.md_files())

    def test_put_rejects_notes_heading_in_details(self):
        node = self.get_node("o1")
        before = self.text("o1")
        # a lone \r is a line break too: Path.read_text (universal newlines) turns it into one on reload
        for details in ("intro\n## Notes\nspilled", "## Notes", "a\r\n## Notes\r\nb", "a\r## Notes\rb",
                        "a\r\n## Notes\rb", "a\r## Notes\r\nb", "\r## Notes"):
            status, body = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "details": details})
            self.assertEqual(status, 400, repr(details))
            self.assertIn("Notes", body["error"])
        self.assertEqual(self.text("o1"), before)
        self.assertEqual(self.log(), [])

    def test_put_stores_details_and_notes_with_unix_newlines(self):
        node = self.get_node("o1")
        body = {"mtime": node["mtime"], "details": "one\rtwo\r\nthree", "notes": "n1\rn2\r\nn3"}
        status, resp = req(self.base, "PUT", "/api/nodes/o1", body)
        self.assertEqual(status, 200)
        self.assertEqual((resp["details"], resp["notes"]), ("one\ntwo\nthree", "n1\nn2\nn3"))
        self.assertEqual(resp, self.get_node("o1"))  # what the client now holds is what a reload gives

    def test_put_returns_the_mtime_of_the_content_it_wrote(self):
        self.age("o1")
        node = self.get_node("o1")
        real_replace = os.replace

        def replace_then_external_edit(src, dst):
            real_replace(src, dst)
            stat = os.stat(dst)
            os.utime(dst, (stat.st_atime, stat.st_mtime + 50))  # Claude's edit lands right after the rename

        with mock.patch.object(os, "replace", replace_then_external_edit):
            status, resp = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"summary": "mine"}})
        self.assertEqual(status, 200)
        self.assertLess(resp["mtime"], self.path("o1").stat().st_mtime)
        # the client holds its own text, so its next save must be a conflict, not a silent overwrite
        status, _ = req(self.base, "PUT", "/api/nodes/o1", {"mtime": resp["mtime"], "fields": {"summary": "again"}})
        self.assertEqual(status, 409)

    def test_put_allows_notes_heading_text_that_is_not_the_heading_line(self):
        node = self.get_node("o1")
        details = "mention ## Notes inline\n### Notes\n## Notes extra"
        notes = "line\n## Notes\nstill my notes"  # only the first heading splits, so notes may contain it
        status, resp = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "details": details, "notes": notes})
        self.assertEqual(status, 200)
        reloaded = self.get_node("o1")
        self.assertEqual((reloaded["details"], reloaded["notes"]), (details, notes))
        self.assertEqual(resp, reloaded)

    def test_put_rejects_malformed_bodies(self):
        node = self.get_node("o1")
        before = self.text("o1")
        mtime = node["mtime"]
        for body in (
            {"fields": {"title": "x"}},                           # no mtime
            {"mtime": "1", "fields": {}},                         # mtime not a number
            {"mtime": True, "fields": {}},                        # bool is not a number
            {"mtime": mtime, "fields": []},                       # fields not an object
            {"mtime": mtime, "fields": {"title": 5}},             # value not a string
            {"mtime": mtime, "fields": {"title": None}},
            {"mtime": mtime, "fields": {"bad: key": "v"}},        # key would corrupt the frontmatter
            {"mtime": mtime, "fields": {"bad\nkey": "v"}},
            {"mtime": mtime, "fields": {"": "v"}},
            {"mtime": mtime, "details": 5},
            {"mtime": mtime, "notes": ["x"]},
        ):
            status, resp = req(self.base, "PUT", "/api/nodes/o1", body)
            self.assertEqual(status, 400, body)
            self.assertIn("error", resp)
        self.assertEqual(self.text("o1"), before)

    def test_bodies_that_are_not_a_json_object_are_400(self):
        before = self.text("o1")
        for data in (b"{not json", b"", b"\xff\xfe", b"[1, 2]", b'"text"', b"null", b"7", b"[" * 100000):
            for method, path in (("PUT", "/api/nodes/o1"), ("POST", "/api/nodes")):
                status, body = send_bytes(self.base, method, path, data)
                self.assertEqual(status, 400, (method, data[:10]))
                self.assertIn("error", body)
        self.assertEqual(self.text("o1"), before)
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])

    def test_oversized_body_is_413(self):
        conn = http.client.HTTPConnection(urlsplit(self.base).netloc, timeout=10)
        try:
            conn.request("POST", "/api/nodes", body=b"{}",
                         headers={"Content-Type": "application/json", "Content-Length": str(10 ** 9)})
            self.assertEqual(conn.getresponse().status, 413)
        finally:
            conn.close()

    def test_put_to_an_unparseable_file_is_422_and_leaves_it(self):
        self.path("o1").write_text("no frontmatter here", encoding="utf-8")
        status, body = req(self.base, "PUT", "/api/nodes/o1", {"mtime": 1.0, "fields": {"title": "x"}})
        self.assertEqual(status, 422)
        self.assertIn("error", body)
        self.assertEqual(self.text("o1"), "no frontmatter here")

    def test_put_leaves_no_temp_files_behind(self):
        node = self.get_node("o1")
        req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"title": "x"}})
        self.assertEqual(sorted(p.name for p in self.folder.iterdir()),
                         [".ideamap-log", "o1.md", "o2.md", "q1.md", "root.md"])


class PostTests(WriteApiTestCase):
    def test_post_creates_child_with_unique_slug(self):
        ids = []
        for _ in range(2):
            status, node = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "New idea"})
            self.assertEqual(status, 201)
            ids.append(node["id"])
            self.assertRegex(node["fields"]["created"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$")
            self.assertEqual(node["fields"]["status"], "open")
            self.assertEqual(node["fields"]["summary"], "")
            self.assertEqual((node["fields"]["parent"], node["fields"]["kind"]), ("q1", "option"))
            self.assertEqual(node["fields"]["title"], "New idea")
            self.assertEqual((node["details"], node["notes"]), ("", ""))
            self.assertEqual(node["mtime"], self.path(node["id"]).stat().st_mtime)
            self.assertEqual(self.get_node(node["id"]), node)
        self.assertEqual(ids, ["new-idea", "new-idea-2"])
        self.assertEqual([p.name for p in self.folder.glob(".*")], [".ideamap-log"])  # no temp file left behind
        self.assertEqual([(e["action"], e["id"]) for e in self.log()],
                         [("created", "new-idea"), ("created", "new-idea-2")])

    def test_post_creates_a_question_and_collapses_newlines_in_the_title(self):
        status, node = req(self.base, "POST", "/api/nodes", {"parent": "root", "kind": "question", "title": "Why\nnow?"})
        self.assertEqual(status, 201)
        self.assertEqual(node["id"], "why-now")
        self.assertEqual(node["fields"]["title"], "Why now?")
        self.assertEqual(list(node["fields"]), ["title", "parent", "kind", "status", "summary", "created"])
        self.assertEqual(self.text("why-now").splitlines()[:2], ["---", "id: why-now"])

    def test_post_never_reuses_the_id_of_a_file_that_does_not_load(self):
        self.path("new-idea").write_text("half written", encoding="utf-8")
        status, node = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "New idea"})
        self.assertEqual((status, node["id"]), (201, "new-idea-2"))
        self.assertEqual(self.text("new-idea"), "half written")

    def test_post_never_overwrites_a_file_that_differs_only_in_case(self):
        # on a case-insensitive filesystem (macOS, Windows) readme.md IS Readme.md
        (self.folder / "Readme.md").write_text("my own notes, not an idea", encoding="utf-8")
        (self.folder / "Other.MD").write_text("also mine", encoding="utf-8")
        for title, expected in (("readme", "readme-2"), ("other", "other-2")):
            status, node = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": title})
            self.assertEqual((status, node["id"]), (201, expected))
        self.assertEqual((self.folder / "Readme.md").read_text(encoding="utf-8"), "my own notes, not an idea")
        self.assertEqual((self.folder / "Other.MD").read_text(encoding="utf-8"), "also mine")

    def test_post_create_is_no_clobber_even_if_the_slug_check_was_wrong(self):
        before = self.text("q1")
        with mock.patch("ideamap_lib.server.slugify_unique", return_value="q1"):  # a name that exists after all
            status, body = req(self.base, "POST", "/api/nodes", {"parent": "root", "kind": "option", "title": "x"})
        self.assertEqual(status, 409)
        self.assertIn("error", body)
        self.assertEqual(self.text("q1"), before)
        self.assertEqual(self.log(), [])
        self.assertEqual(sorted(p.name for p in self.folder.iterdir()), ["o1.md", "o2.md", "q1.md", "root.md"])

    def test_post_title_that_collides_with_root_gets_a_suffix(self):
        status, node = req(self.base, "POST", "/api/nodes", {"parent": "root", "kind": "option", "title": "Root"})
        self.assertEqual((status, node["id"]), (201, "root-2"))

    def test_post_missing_parent_404_and_bad_kind_400(self):
        status, body = req(self.base, "POST", "/api/nodes", {"parent": "nope", "kind": "option", "title": "x"})
        self.assertEqual(status, 404)
        self.assertIn("error", body)
        for payload in (
            {"parent": "q1", "kind": "bogus", "title": "x"},
            {"parent": "q1", "kind": "topic", "title": "x"},
            {"parent": "q1", "title": "x"},
            {"parent": "q1", "kind": ["option"], "title": "x"},
            {"parent": "q1", "kind": "option"},
            {"parent": "q1", "kind": "option", "title": 5},
            {"kind": "option", "title": "x"},
            {"parent": ["q1"], "kind": "option", "title": "x"},
        ):
            status, body = req(self.base, "POST", "/api/nodes", payload)
            self.assertEqual(status, 400, payload)
            self.assertIn("error", body)
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])
        self.assertEqual(self.log(), [])


class DeleteTests(WriteApiTestCase):
    def test_delete_cascades_and_logs_each_id(self):
        status, body = req(self.base, "DELETE", "/api/nodes/q1")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"deleted": ["q1", "o1", "o2"]})
        self.assertEqual(self.md_files(), ["root.md"])
        self.assertEqual([(e["action"], e["id"]) for e in self.log()],
                         [("deleted", "q1"), ("deleted", "o1"), ("deleted", "o2")])

    def test_delete_leaf_leaves_siblings(self):
        status, body = req(self.base, "DELETE", "/api/nodes/o1")
        self.assertEqual((status, body), (200, {"deleted": ["o1"]}))
        self.assertEqual(self.md_files(), ["o2.md", "q1.md", "root.md"])

    def test_delete_root_400(self):
        status, body = req(self.base, "DELETE", "/api/nodes/root")
        self.assertEqual(status, 400)
        self.assertIn("error", body)
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])
        self.assertEqual(self.log(), [])

    def test_delete_unknown_404_and_bad_slug_400(self):
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/nope")[0], 404)
        for bad_id in ("..%2Froot", "../root", "UPPER", ""):
            self.assertEqual(req(self.base, "DELETE", "/api/nodes/" + bad_id)[0], 400, bad_id)
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])

    def test_delete_in_cycle_terminates(self):
        write_node(self.folder, "a", parent="b", created="2026-01-02T00:00:00")
        write_node(self.folder, "b", parent="a", created="2026-01-02T00:00:01")
        status, body = req(self.base, "DELETE", "/api/nodes/a")
        self.assertEqual(status, 200)
        self.assertEqual(body["deleted"], ["a", "b"])
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])


class WriteGuardTests(WriteApiTestCase):
    def test_write_requires_json_content_type(self):
        node = self.get_node("o1")
        before = self.text("o1")
        post = {"parent": "q1", "kind": "option", "title": "Sneaky"}
        put = {"mtime": node["mtime"], "fields": {"title": "Sneaky"}}
        for content_type in ("text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "", "application/jsonx"):
            headers = {"Content-Type": content_type}
            self.assertEqual(req(self.base, "POST", "/api/nodes", post, headers)[0], 415, content_type)
            self.assertEqual(req(self.base, "PUT", "/api/nodes/o1", put, headers)[0], 415, content_type)
        self.assertEqual(req(self.base, "POST", "/api/nodes")[0], 415)  # no body, no Content-Type
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])
        self.assertEqual(self.text("o1"), before)
        self.assertEqual(self.log(), [])

    def test_content_type_parameters_are_accepted(self):
        for content_type in ("application/json; charset=utf-8", "Application/JSON"):
            status, _ = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "T"},
                            {"Content-Type": content_type})
            self.assertEqual(status, 201, content_type)

    def test_write_with_foreign_origin_403(self):
        node = self.get_node("o1")
        before = self.text("o1")
        headers = {"Origin": "http://evil.example"}
        self.assertEqual(req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "x"}, headers)[0], 403)
        self.assertEqual(req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"title": "x"}}, headers)[0], 403)
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/o1", headers=headers)[0], 403)
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])
        self.assertEqual(self.text("o1"), before)
        self.assertEqual(self.log(), [])

    def test_write_with_foreign_host_403(self):
        headers = {"Host": "evil.example"}
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/o1", headers=headers)[0], 403)
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])

    def test_wrong_method_or_route_for_writes_is_405(self):
        for method, path in (("POST", "/api/nodes/o1"), ("PUT", "/api/nodes"), ("DELETE", "/api/nodes"),
                             ("POST", "/nope")):
            status, body = req(self.base, method, path, {})
            self.assertEqual(status, 405, (method, path))
            self.assertIn("error", body)


class ConcurrencyTests(WriteApiTestCase):
    def test_concurrent_puts_with_the_same_mtime_only_one_wins(self):
        self.age("o1")
        node = self.get_node("o1")
        statuses = []  # list.append is atomic

        def put(n: int) -> None:
            body = {"mtime": node["mtime"], "fields": {"summary": "writer %d" % n}}
            statuses.append(req(self.base, "PUT", "/api/nodes/o1", body)[0])

        threads = [threading.Thread(target=put, args=(n,)) for n in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(statuses), [200] + [409] * 7)
        self.assertEqual([e["action"] for e in self.log()], ["updated"])

    def test_a_failed_write_releases_the_lock(self):
        body = {"parent": "q1", "kind": "option", "title": "Again"}
        with mock.patch("ideamap_lib.server.log_event", side_effect=OSError("disk full")):
            status, resp = req(self.base, "POST", "/api/nodes", body)
        self.assertEqual((status, resp), (500, {"error": "internal error"}))
        status, _ = req(self.base, "POST", "/api/nodes", body)  # would hang if the lock were still held
        self.assertEqual(status, 201)


VICTIM_BYTES = b"precious user data\n"


class SymlinkedLogTests(WriteApiTestCase):
    """The activity log is best-effort: a planted `.ideamap-log` symlink or pipe is never written through, and no request fails."""

    def setUp(self):
        super().setUp()
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        self.victim = Path(outside.name) / "victim.txt"
        self.victim.write_bytes(VICTIM_BYTES)
        self.link = self.folder / ".ideamap-log"

    def test_log_event_does_not_append_through_a_symlink(self):
        symlink_or_skip(self.victim, self.link)
        log_event(self.folder, "updated", "o1")  # no exception: logging is best-effort
        self.assertEqual(self.victim.read_bytes(), VICTIM_BYTES)
        self.assertTrue(self.link.is_symlink())

    def test_log_event_does_not_create_the_target_of_a_dangling_symlink(self):
        self.victim.unlink()
        symlink_or_skip(self.victim, self.link)
        log_event(self.folder, "created", "o9")
        self.assertFalse(self.victim.exists())

    def test_log_event_skips_a_directory_in_the_way(self):
        self.link.mkdir()
        log_event(self.folder, "updated", "o1")
        self.assertEqual(list(self.link.iterdir()), [])

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_log_event_does_not_block_on_a_named_pipe(self):
        os.mkfifo(str(self.link))
        worker = threading.Thread(target=log_event, args=(self.folder, "updated", "o1"), daemon=True)
        worker.start()
        worker.join(5)
        self.assertFalse(worker.is_alive(), "log_event blocked opening a named pipe")

    def test_put_post_and_delete_still_succeed_when_the_log_is_a_symlink(self):
        symlink_or_skip(self.victim, self.link)
        node = self.get_node("o1")
        status, saved = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"summary": "x"}})
        self.assertEqual(status, 200)
        self.assertEqual(saved["fields"]["summary"], "x")
        status, created = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "New one"})
        self.assertEqual(status, 201)
        status, deleted = req(self.base, "DELETE", "/api/nodes/o2")
        self.assertEqual(status, 200)
        self.assertEqual(deleted, {"deleted": ["o2"]})
        self.assertEqual(self.victim.read_bytes(), VICTIM_BYTES)
        self.assertIn(created["id"], [p.stem for p in self.folder.glob("*.md")])  # the writes themselves went through
        self.assertFalse(self.path("o2").exists())

    def test_put_still_logs_normally_next_to_nothing_planted(self):
        node = self.get_node("o1")
        status, _ = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"summary": "y"}})
        self.assertEqual(status, 200)
        self.assertEqual([(e["action"], e["id"]) for e in self.log()], [("updated", "o1")])
        self.assertFalse(self.link.is_symlink())


class PlantedTempFileTests(WriteApiTestCase):
    """A symlink planted at a guessable temp name must not make a save write the node text onto another file."""

    PLANTED = (".{id}.md.tmp", "{id}.md.tmp", ".{id}.md.new", ".{id}.md.ideamap-tmp", "{id}.md~")

    def setUp(self):
        super().setUp()
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        self.victim = Path(outside.name) / "victim.txt"
        self.victim.write_bytes(VICTIM_BYTES)

    def plant(self, node_id: str):
        for pattern in self.PLANTED:
            symlink_or_skip(self.victim, self.folder / pattern.format(id=node_id))

    def test_put_does_not_write_through_a_symlink_at_a_guessable_temp_name(self):
        self.plant("o1")
        node = self.get_node("o1")
        status, saved = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"summary": "kept"}})
        self.assertEqual(status, 200)
        self.assertEqual(saved["fields"]["summary"], "kept")
        self.assertEqual(self.get_node("o1")["fields"]["summary"], "kept")
        self.assertEqual(self.victim.read_bytes(), VICTIM_BYTES)
        self.assertFalse(self.path("o1").is_symlink())

    def test_post_does_not_write_through_a_symlink_at_a_guessable_temp_name(self):
        self.plant("new-idea")
        status, created = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "New idea"})
        self.assertEqual((status, created["id"]), (201, "new-idea"))
        self.assertEqual(self.victim.read_bytes(), VICTIM_BYTES)
        self.assertEqual(self.get_node("new-idea")["fields"]["title"], "New idea")
        self.assertFalse(self.path("new-idea").is_symlink())

    def test_the_temp_file_is_hidden_and_not_markdown_so_no_listing_picks_it_up(self):
        seen = []
        real_replace, real_link = os.replace, os.link

        def spy_replace(src, dst):
            seen.append(os.path.basename(src))
            real_replace(src, dst)

        def spy_link(src, dst):
            seen.append(os.path.basename(src))
            real_link(src, dst)

        node = self.get_node("o1")
        with mock.patch("os.replace", side_effect=spy_replace), mock.patch("os.link", side_effect=spy_link):
            req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"summary": "x"}})
            req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "Fresh"})
        self.assertEqual(len(seen), 2)
        for name in seen:
            self.assertTrue(name.startswith("."), name)
            self.assertFalse(name.lower().endswith(".md"), name)
        self.assertEqual(len(set(seen)), 2)  # a different name each time

    def test_node_files_keep_the_mode_the_umask_gives_them(self):
        for umask, expected in ((0o022, 0o644), (0o027, 0o640)):
            with self.subTest(umask=oct(umask)):
                self.addCleanup(os.umask, os.umask(umask))
                node = self.get_node("o1")
                status, _ = req(self.base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"summary": oct(umask)}})
                self.assertEqual(status, 200)
                status, created = req(self.base, "POST", "/api/nodes",
                                      {"parent": "q1", "kind": "option", "title": "Mode %o" % umask})
                self.assertEqual(status, 201)
                for node_id in ("o1", created["id"]):
                    mode = stat.S_IMODE(self.path(node_id).stat().st_mode)
                    self.assertEqual(mode, expected, node_id)
                    self.assertEqual(mode & 0o002, 0)  # never world-writable, never forced to 0600


STATE_HINT = "it must be a folder you own that only you can write to (chmod 700)"


def state_error(what: str, where) -> str:
    """The 503 text of the focus routes: what failed, the state folder (escaped) and what it must be."""
    return "cannot %s the focus: the state folder %s is unavailable; %s" % (what, printable_path(Path(where)), STATE_HINT)

FOREIGN = (
    ("Host", "evil.example"),
    ("Origin", "http://evil.example"),
    ("Origin", "null"),
    ("Origin", "http://127.0.0.1:1"),
)


class FocusApiTestCase(WriteApiTestCase):
    """A brainstorm served with a state folder of its own, patched in before the server starts."""

    def setUp(self):
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        self.state = Path(outside.name) / "state"  # nothing makes it until a focus is stored
        patcher = mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": str(self.state)})
        patcher.start()
        self.addCleanup(patcher.stop)
        super().setUp()

    def put_focus(self, node_id: str):
        return req(self.base, "PUT", "/api/focus", {"id": node_id})

    def reported(self):
        """The focus GET /api/nodes reports."""
        status, body = req(self.base, "GET", "/api/nodes")
        self.assertEqual(status, 200)
        return body["focus"]

    def stored(self):
        """The focus id in the state folder, whether or not its node exists (None if none)."""
        found = state.read_focus(self.folder)
        return None if found is None else found["id"]


class FocusPutTests(FocusApiTestCase):
    def test_put_focus_sets_it_and_get_nodes_reports_it(self):
        self.assertEqual(self.put_focus("o1"), (200, {"focus": "o1"}))
        self.assertEqual((self.reported(), self.stored()), ("o1", "o1"))
        self.assertEqual(self.put_focus("q1"), (200, {"focus": "q1"}))  # a new focus replaces the old one
        self.assertEqual((self.reported(), self.stored()), ("q1", "q1"))
        self.assertEqual(self.put_focus("root"), (200, {"focus": "root"}))
        self.assertEqual(self.reported(), "root")
        self.assertEqual(self.put_focus("q1"), (200, {"focus": "q1"}))  # the same one again is fine
        self.assertEqual(req(self.base, "PUT", "/api/focus?x=1", {"id": "o2"}), (200, {"focus": "o2"}))
        self.assertEqual(self.reported(), "o2")

    def test_the_focus_is_state_on_the_machine_not_part_of_the_brainstorm(self):
        self.put_focus("o1")
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])
        self.assertEqual(sorted(p.name for p in self.folder.iterdir()), self.md_files())  # no file, no log line
        self.assertEqual(self.log(), [])
        self.assertEqual(len(list((self.state / "focus").iterdir())), 1)

    def test_focus_is_null_when_unset_or_node_gone(self):
        self.assertIsNone(self.reported())
        self.put_focus("o1")
        self.assertEqual(self.reported(), "o1")
        self.path("o1").unlink()  # removed by hand, not through the API
        self.assertEqual(self.stored(), "o1")
        self.assertIsNone(self.reported())
        self.assertEqual(req(self.base, "GET", "/api/nodes")[0], 200)

    def test_put_focus_rejects_bad_unknown_and_oversized_ids_and_non_json(self):
        bad_ids = (5, 1.5, True, None, ["o1"], {"id": "o1"}, "", "../x", "..%2Fx", "a/b", "UPPER", "a.b", "o1\n",
                   " o1", "o 1", "o1\x00", "caf\u00e9", "\uff4f1", "\u0663", "a" * 65, "a" * 5000)
        for node_id in bad_ids:
            status, body = req(self.base, "PUT", "/api/focus", {"id": node_id})
            self.assertEqual(status, 400, repr(node_id)[:40])
            self.assertIn("error", body)
        status, body = req(self.base, "PUT", "/api/focus", {})
        self.assertEqual(status, 400)
        self.assertIn("error", body)
        for node_id in ("nope", "a" * 64):  # a slug of exactly the longest length is valid, so it is just unknown
            status, body = self.put_focus(node_id)
            self.assertEqual((status, body), (404, {"error": "no such idea: " + node_id}))
        for data in (b"{not json", b"", b"\xff\xfe", b"[1, 2]", b'"o1"', b"null", b"7", b"[" * 100000):
            status, body = send_bytes(self.base, "PUT", "/api/focus", data)
            self.assertEqual(status, 400, data[:10])
            self.assertIn("error", body)
        self.assertFalse(self.state.exists())  # nothing reached the state folder
        self.assertIsNone(self.reported())

    def test_put_focus_requires_json_content_type(self):
        for content_type in ("text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "",
                             "application/jsonx"):
            status, body = send_bytes(self.base, "PUT", "/api/focus", b'{"id": "o1"}', content_type)
            self.assertEqual(status, 415, content_type)
            self.assertIn("error", body)
        status, _ = send_bytes(self.base, "PUT", "/api/focus", b"id=o1", "application/x-www-form-urlencoded")
        self.assertEqual(status, 415)
        self.assertEqual(req(self.base, "PUT", "/api/focus")[0], 415)  # no body, no Content-Type
        self.assertFalse(self.state.exists())
        for content_type in ("application/json; charset=utf-8", "Application/JSON"):
            status, _ = req(self.base, "PUT", "/api/focus", {"id": "o1"}, {"Content-Type": content_type})
            self.assertEqual(status, 200, content_type)

    def test_put_focus_body_over_the_limit_is_413(self):
        conn = http.client.HTTPConnection(urlsplit(self.base).netloc, timeout=10)
        try:
            conn.request("PUT", "/api/focus", body=b'{"id": "o1"}',
                         headers={"Content-Type": "application/json", "Content-Length": str(MAX_BODY + 1)})
            self.assertEqual(conn.getresponse().status, 413)
        finally:
            conn.close()
        self.assertFalse(self.state.exists())
        padding = "x" * (MAX_BODY - len('{"id": "o1", "pad": ""}'))  # exactly the limit is still accepted
        data = ('{"id": "o1", "pad": "%s"}' % padding).encode("utf-8")
        self.assertEqual(len(data), MAX_BODY)
        self.assertEqual(send_bytes(self.base, "PUT", "/api/focus", data), (200, {"focus": "o1"}))

    def test_a_missing_content_length_is_400(self):
        conn = http.client.HTTPConnection(urlsplit(self.base).netloc, timeout=10)
        try:
            conn.putrequest("PUT", "/api/focus")
            conn.putheader("Content-Type", "application/json")
            conn.endheaders()
            self.assertEqual(conn.getresponse().status, 400)
        finally:
            conn.close()
        self.assertFalse(self.state.exists())


class FocusDeleteTests(FocusApiTestCase):
    def test_delete_focus_is_idempotent(self):
        self.assertEqual(req(self.base, "DELETE", "/api/focus"), (200, {"focus": None}))  # none set, no state folder
        self.assertFalse(self.state.exists())  # clearing nothing makes nothing
        self.put_focus("o1")
        self.assertEqual(req(self.base, "DELETE", "/api/focus"), (200, {"focus": None}))
        self.assertEqual((self.reported(), self.stored()), (None, None))
        self.assertEqual(req(self.base, "DELETE", "/api/focus"), (200, {"focus": None}))
        self.assertEqual(req(self.base, "DELETE", "/api/focus?x=1"), (200, {"focus": None}))
        self.assertEqual(self.put_focus("o2"), (200, {"focus": "o2"}))  # and a focus can be set again
        self.assertEqual(self.md_files(), ["o1.md", "o2.md", "q1.md", "root.md"])

    def test_delete_focus_leaves_other_state_alone(self):
        other = Path(tempfile.mkdtemp(dir=str(self.state.parent)))
        write_node(other, "root", parent="", kind="topic")
        self.put_focus("o1")
        self.assertTrue(state.write_focus(other, "root"))  # another brainstorm's focus
        req(self.base, "DELETE", "/api/focus")
        self.assertEqual(state.read_focus(other)["id"], "root")
        self.assertIsNone(state.read_focus(self.folder))


class FocusRouteGuardTests(FocusApiTestCase):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.put_focus("q1"), (200, {"focus": "q1"}))  # something to lose

    def test_foreign_host_and_origin_are_403_for_put_and_delete(self):
        for name, value in FOREIGN:
            headers = {name: value}
            for method, body in (("PUT", {"id": "o1"}), ("DELETE", None)):
                status, resp = req(self.base, method, "/api/focus", body, headers)
                self.assertEqual(status, 403, (method, name, value))
                self.assertIn("error", resp)
            self.assertEqual(self.stored(), "q1", (name, value))  # neither set nor cleared

    def test_guards_run_before_the_body_is_looked_at(self):
        headers = {"Origin": "http://evil.example"}
        self.assertEqual(req(self.base, "PUT", "/api/focus", {"id": 5}, headers)[0], 403)
        self.assertEqual(req(self.base, "PUT", "/api/focus", {"id": "nope"}, headers)[0], 403)
        self.assertEqual(req(self.base, "PUT", "/api/focus", {"id": "o1"},
                             {"Origin": "http://evil.example", "Content-Type": "text/plain"})[0], 403)
        headers = {"Host": "evil.example", "Origin": "http://127.0.0.1:" + self.base.rsplit(":", 1)[1]}
        self.assertEqual(req(self.base, "DELETE", "/api/focus", headers=headers)[0], 403)
        self.assertEqual(self.stored(), "q1")

    def test_a_cross_site_form_post_or_put_changes_nothing(self):
        form = {"Content-Type": "text/plain", "Origin": "http://evil.example"}
        self.assertEqual(req(self.base, "POST", "/api/focus", {"id": "o1"}, form)[0], 403)
        self.assertEqual(req(self.base, "PUT", "/api/focus", {"id": "o1"}, form)[0], 403)
        # the same forms without an Origin (a client that sends none) fail on the content type or the method
        plain = {"Content-Type": "text/plain"}
        self.assertEqual(req(self.base, "PUT", "/api/focus", {"id": "o1"}, plain)[0], 415)
        self.assertEqual(req(self.base, "POST", "/api/focus", {"id": "o1"}, plain)[0], 405)
        status, _ = send_bytes(self.base, "POST", "/api/focus", b"id=o1", "application/x-www-form-urlencoded")
        self.assertEqual(status, 405)
        self.assertEqual(self.stored(), "q1")

    def test_other_methods_on_the_focus_route_are_405_with_allow(self):
        for method in ("GET", "POST", "PATCH", "HEAD", "OPTIONS"):
            status, headers, raw = req_raw(self.base, method, "/api/focus", {"id": "o1"} if method == "POST" else None)
            self.assertEqual(status, 405, method)
            self.assertEqual(headers["Allow"], "PUT, DELETE", method)
            self.assertEqual(headers["Content-Type"], "application/json; charset=utf-8")
            if method != "HEAD":
                self.assertIn("error", json.loads(raw.decode("utf-8")))
            else:
                self.assertEqual(raw, b"")
        for method in ("GET", "POST", "PATCH", "HEAD", "OPTIONS"):  # still guarded first
            self.assertEqual(req_raw(self.base, method, "/api/focus", headers={"Host": "evil.example"})[0], 403, method)
        self.assertEqual(self.stored(), "q1")

    def test_the_other_routes_keep_their_answers(self):
        self.assertEqual(req(self.base, "GET", "/api/nope")[0], 404)
        status, headers, _ = req_raw(self.base, "OPTIONS", "/api/nodes")
        self.assertEqual((status, headers["Allow"]), (405, "GET, PUT, POST, DELETE"))
        for path in ("/api/focus/", "/api/focusx", "/api/focus/o1"):
            self.assertEqual(req(self.base, "PUT", path, {"id": "o1"})[0], 405, path)
            self.assertEqual(req(self.base, "DELETE", path)[0], 405, path)
        self.assertEqual(self.stored(), "q1")


class FocusResponseHeaderTests(FocusApiTestCase):
    def test_every_focus_response_has_no_cors_headers_and_cannot_be_framed(self):
        port = self.base.rsplit(":", 1)[1]
        cases = [
            ("200 put", "PUT", {"id": "o1"}, {}, 200),
            ("200 delete", "DELETE", None, {}, 200),
            ("400 bad id", "PUT", {"id": "A B"}, {}, 400),
            ("403 host", "PUT", {"id": "o1"}, {"Host": "evil.example"}, 403),
            ("403 origin", "DELETE", None, {"Origin": "http://evil.example"}, 403),
            ("403 origin with a cors preflight", "OPTIONS", None,
             {"Origin": "http://evil.example", "Access-Control-Request-Method": "PUT"}, 403),
            ("404 unknown id", "PUT", {"id": "nope"}, {}, 404),
            ("405 get", "GET", None, {}, 405),
            ("405 same-origin preflight", "OPTIONS", None,
             {"Origin": "http://127.0.0.1:" + port, "Access-Control-Request-Method": "PUT"}, 405),
            ("415 text", "PUT", {"id": "o1"}, {"Content-Type": "text/plain"}, 415),
        ]
        for label, method, body, headers, expected in cases:
            with self.subTest(label):
                status, resp_headers, _ = req_raw(self.base, method, "/api/focus", body, headers)
                self.assertEqual(status, expected)
                self.assert_no_cors_and_no_framing(resp_headers)
        with mock.patch.object(state, "write_focus", return_value=False), \
                mock.patch.object(state, "clear_focus", return_value=False):
            for method, body in (("PUT", {"id": "o1"}), ("DELETE", None)):
                with self.subTest("503 " + method):
                    status, resp_headers, _ = req_raw(self.base, method, "/api/focus", body)
                    self.assertEqual(status, 503)
                    self.assert_no_cors_and_no_framing(resp_headers)

    def assert_no_cors_and_no_framing(self, headers):
        names = [name.lower() for name in headers.keys()]
        self.assertEqual([n for n in names if n.startswith("access-control-")], [])
        self.assertEqual(headers["X-Frame-Options"], "DENY")
        self.assertIn("frame-ancestors 'none'", headers["Content-Security-Policy"])


class FocusAndNodeDeleteTests(FocusApiTestCase):
    def test_deleting_the_focused_node_or_its_ancestor_clears_the_focus(self):
        for focused, victim in (("o1", "o1"), ("o1", "q1"), ("q1", "q1")):
            with self.subTest(focused=focused, victim=victim):
                self.put_focus(focused)
                status, _ = req(self.base, "DELETE", "/api/nodes/" + victim)
                self.assertEqual(status, 200)
                self.assertEqual((self.reported(), self.stored()), (None, None))  # cleared, not just hidden
                for node_id in ("q1", "o1", "o2"):  # the node comes back (Claude writes it again)
                    if not self.path(node_id).exists():
                        write_node(self.folder, node_id, kind="question" if node_id == "q1" else "option",
                                   parent="root" if node_id == "q1" else "q1")
                self.assertIsNone(self.reported())

    def test_deleting_another_node_keeps_the_focus(self):
        self.put_focus("o2")
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/o1")[0], 200)  # a sibling
        self.assertEqual((self.reported(), self.stored()), ("o2", "o2"))
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/o2")[0], 200)
        self.assertEqual((self.reported(), self.stored()), (None, None))
        self.put_focus("q1")
        write_node(self.folder, "o3", parent="q1")
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/o3")[0], 200)  # a descendant of the focus
        self.assertEqual((self.reported(), self.stored()), ("q1", "q1"))

    def test_deleting_a_node_that_does_not_exist_or_the_root_keeps_the_focus(self):
        self.put_focus("o1")
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/nope")[0], 404)
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/root")[0], 400)  # a refused delete changes nothing
        self.assertEqual((self.reported(), self.stored()), ("o1", "o1"))

    def test_the_delete_answer_does_not_change(self):
        self.put_focus("o1")
        self.assertEqual(req(self.base, "DELETE", "/api/nodes/q1"), (200, {"deleted": ["q1", "o1", "o2"]}))

    def test_a_delete_succeeds_when_the_focus_cannot_be_cleared(self):
        self.put_focus("o1")
        with mock.patch.object(state, "clear_focus", return_value=False):
            status, body = req(self.base, "DELETE", "/api/nodes/o1")
        self.assertEqual((status, body), (200, {"deleted": ["o1"]}))
        self.assertFalse(self.path("o1").exists())
        self.assertIsNone(self.reported())  # a focus whose node is gone is not reported

    def test_the_focus_of_another_brainstorm_is_not_touched(self):
        other = Path(tempfile.mkdtemp(dir=str(self.state.parent)))
        make_basic(other)
        self.assertTrue(state.write_focus(other, "o1"))
        self.put_focus("o1")
        req(self.base, "DELETE", "/api/nodes/o1")
        self.assertEqual(state.read_focus(other)["id"], "o1")


class FocusConcurrencyTests(FocusApiTestCase):
    def test_concurrent_puts_leave_one_valid_focus(self):
        statuses = []  # list.append is atomic

        def put(node_id: str) -> None:
            for _ in range(15):
                statuses.append(self.put_focus(node_id)[0])

        threads = [threading.Thread(target=put, args=(node_id,)) for node_id in ("o1", "o2")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(statuses, [200] * 30)
        final = self.reported()
        self.assertIn(final, ("o1", "o2"))
        files = list((self.state / "focus").iterdir())  # one file, no leftovers, valid JSON
        self.assertEqual([p.name for p in files], [state.folder_key(self.folder) + ".json"])
        stored = json.loads(files[0].read_text(encoding="utf-8"))
        self.assertEqual(sorted(stored), ["folder", "id", "set_at"])
        self.assertEqual(stored["id"], final)

    def test_focus_changes_run_under_the_write_lock(self):
        server = create_server(self.folder)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()

        def stop() -> None:
            server.shutdown()
            server.server_close()
            thread.join()

        self.addCleanup(stop)
        base = "http://127.0.0.1:%d" % server.server_address[1]
        held = []
        real_write, real_clear = state.write_focus, state.clear_focus

        def write(folder, node_id):
            held.append(("write", server.write_lock.locked()))
            return real_write(folder, node_id)

        def clear(folder):
            held.append(("clear", server.write_lock.locked()))
            return real_clear(folder)

        with mock.patch.object(state, "write_focus", write), mock.patch.object(state, "clear_focus", clear):
            self.assertEqual(req(base, "PUT", "/api/focus", {"id": "o1"})[0], 200)
            self.assertEqual(req(base, "DELETE", "/api/focus")[0], 200)
            self.assertEqual(req(base, "PUT", "/api/focus", {"id": "o2"})[0], 200)
            self.assertEqual(req(base, "DELETE", "/api/nodes/o2")[0], 200)
        self.assertEqual(held, [("write", True), ("clear", True), ("write", True), ("clear", True)])
        self.assertFalse(server.write_lock.locked())


class FocusStateUnavailableTests(WriteApiTestCase):
    """A state folder that cannot be used: the focus routes say 503, everything else carries on."""

    def unusable(self, root: Path):
        """(label, value for IDEAMAP_STATE_DIR) of state folders that must be refused."""
        plain = root / "plain-file"
        plain.write_bytes(b"not a folder")
        yield "a regular file", plain
        real = root / "real"
        real.mkdir(mode=0o700)
        link = root / "link"
        symlink_or_skip(real, link)
        yield "a symlink to a folder", link
        dangling = root / "dangling"
        symlink_or_skip(root / "missing", dangling)
        yield "a dangling symlink", dangling
        if hasattr(os, "getuid"):
            open_dir = root / "open"
            open_dir.mkdir()
            os.chmod(str(open_dir), 0o777)
            yield "a folder everybody can write to", open_dir

    def test_state_unavailable_gives_503_and_the_rest_of_the_api_still_works(self):
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        root = Path(outside.name)
        for label, value in self.unusable(root):
            with self.subTest(label), mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": str(value)}), \
                    serving(self.folder) as base:
                for method, body, what in (("PUT", {"id": "o1"}, "store"), ("DELETE", None, "clear")):
                    self.assertEqual(req(base, method, "/api/focus", body),
                                     (503, {"error": state_error(what, value)}), method)
                status, listing = req(base, "GET", "/api/nodes")
                self.assertEqual(status, 200)
                self.assertIsNone(listing["focus"])
                self.assertEqual(len(listing["nodes"]), 4)
                node = next(n for n in listing["nodes"] if n["id"] == "o1")
                status, saved = req(base, "PUT", "/api/nodes/o1", {"mtime": node["mtime"], "fields": {"summary": label}})
                self.assertEqual((status, saved["fields"]["summary"]), (200, label))
                status, created = req(base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "Extra"})
                self.assertEqual(status, 201)
                status, deleted = req(base, "DELETE", "/api/nodes/" + created["id"])
                self.assertEqual((status, deleted), (200, {"deleted": [created["id"]]}))
                self.assertEqual(req(base, "PUT", "/api/focus", {"id": "nope"})[0], 404)  # still checked first
                self.assertEqual(req(base, "PUT", "/api/focus", {"id": 5})[0], 400)
        self.assertEqual((root / "plain-file").read_bytes(), b"not a folder")
        self.assertEqual(list((root / "real").iterdir()), [])  # nothing was written through the link
        self.assertFalse((root / "missing").exists())

    def test_a_failing_focus_write_does_not_hold_the_lock(self):
        where = os.environ["IDEAMAP_STATE_DIR"]
        with mock.patch.object(state, "write_focus", return_value=False):
            self.assertEqual(req(self.base, "PUT", "/api/focus", {"id": "o1"}), (503, {"error": state_error("store", where)}))
        with mock.patch.object(state, "clear_focus", return_value=False):
            self.assertEqual(req(self.base, "DELETE", "/api/focus"), (503, {"error": state_error("clear", where)}))
        status, _ = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "Again"})
        self.assertEqual(status, 201)  # would hang if the lock were still held

    def test_an_unexpected_error_is_500_and_releases_the_lock(self):
        with mock.patch.object(state, "write_focus", side_effect=RuntimeError("boom")):
            self.assertEqual(req(self.base, "PUT", "/api/focus", {"id": "o1"}), (500, {"error": "internal error"}))
        status, _ = req(self.base, "POST", "/api/nodes", {"parent": "q1", "kind": "option", "title": "Again"})
        self.assertEqual(status, 201)


class ActivityLogTests(unittest.TestCase):
    def test_log_event_appends_one_json_line_per_event(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            log_event(folder, "created", "a")
            log_event(folder, "updated", "a")
            log_event(folder, "deleted", "a")
            lines = (folder / ".ideamap-log").read_text(encoding="utf-8").split("\n")
        self.assertEqual(lines[-1], "")
        events = [json.loads(line) for line in lines[:-1]]
        self.assertEqual([e["action"] for e in events], ["created", "updated", "deleted"])
        for event in events:
            self.assertEqual(sorted(event), ["action", "id", "time"])
            self.assertEqual(event["id"], "a")
            self.assertRegex(event["time"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$")


if __name__ == "__main__":
    unittest.main()
