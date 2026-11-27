import os
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from typing import Optional
from unittest import mock

from ideamap_lib.nodes import (
    KINDS,
    SLUG_RE,
    STATUSES,
    Node,
    NodeFormatError,
    NoRootError,
    Tree,
    build_tree,
    clean_value,
    descendants,
    has_notes_heading,
    load_folder,
    normalize_newlines,
    now_iso,
    parse_node,
    render_outline,
    serialize_node,
    slugify_unique,
    valid_field_key,
)
from tests.helpers import make_basic, write_node

CANON = (
    "---\nid: a\ntitle: A\nparent: root\nkind: option\nstatus: open\nsummary: s\n"
    "created: 2026-11-25T14:03:00\nmood: calm\n---\nDetails\n\n## Notes\nmine\n"
)


def mk(node_id: str, parent: str = "root", created: str = "2026-01-01T00:00:00",
       title: Optional[str] = None, **extra: str) -> Node:
    fields = {"title": node_id if title is None else title, "parent": parent, "created": created}
    fields.update(extra)
    return Node(node_id, fields)


def root_node() -> Node:
    return mk("root", parent="", kind="topic")


class ConstantsTest(unittest.TestCase):
    def test_constants(self):
        self.assertEqual(KINDS, ("topic", "question", "option"))
        self.assertEqual(STATUSES, ("open", "chosen", "rejected", "parked"))
        self.assertTrue(SLUG_RE.match("a-b-2"))
        self.assertFalse(SLUG_RE.match("Bad Name"))
        self.assertFalse(SLUG_RE.match("../x"))
        self.assertFalse(SLUG_RE.match("abc\n"))
        self.assertFalse(SLUG_RE.match(""))


class NodeTest(unittest.TestCase):
    def test_properties_default_to_empty_string(self):
        n = Node("a", {"title": "A", "mood": "calm"})
        self.assertEqual(n.title, "A")
        for prop in ("parent", "kind", "status", "summary", "created"):
            self.assertEqual(getattr(n, prop), "")

    def test_json_roundtrip(self):
        n = Node("a", {"title": "A", "mood": "calm"}, "det", "nts", mtime=12.5)
        d = n.to_json()
        self.assertEqual(
            d, {"id": "a", "fields": {"title": "A", "mood": "calm"},
                "details": "det", "notes": "nts", "mtime": 12.5})
        self.assertEqual(list(d["fields"]), ["title", "mood"])
        self.assertEqual(Node.from_json(d), n)
        self.assertEqual(Node.from_json(d).mtime, 12.5)
        self.assertNotIn("mtime", n.to_json(with_mtime=False))

    def test_json_does_not_alias_fields(self):
        n = Node("a", {"title": "A"})
        n.to_json()["fields"]["title"] = "changed"
        self.assertEqual(n.title, "A")

    def test_mtime_ignored_in_equality(self):
        self.assertEqual(Node("a", {"title": "A"}, mtime=1.0), Node("a", {"title": "A"}, mtime=2.0))

    def test_clean_value(self):
        self.assertEqual(clean_value("x\ny"), "x y")
        self.assertEqual(clean_value("x\r\ny"), "x y")
        self.assertEqual(clean_value("x\ry"), "x y")
        self.assertEqual(clean_value("  padded \n"), "padded")

    def test_now_iso_format(self):
        s = now_iso()
        self.assertRegex(s, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$")
        datetime.strptime(s, "%Y-%m-%dT%H:%M:%S")


class ParseSerializeTest(unittest.TestCase):
    def test_roundtrip_keeps_order_unknown_keys_and_notes(self):
        n = parse_node("a", CANON)
        self.assertEqual(list(n.fields), ["title", "parent", "kind", "status", "summary", "created", "mood"])
        self.assertEqual((n.details, n.notes), ("Details", "mine"))
        self.assertEqual(serialize_node(n), CANON)

    def test_value_with_colon_hash_and_quotes_kept(self):
        self.assertEqual(parse_node("a", '---\ntitle: Plan: A # "B"\n---\n').fields["title"], 'Plan: A # "B"')

    def test_id_key_ignored_filename_wins(self):
        n = parse_node("real", "---\nid: other\ntitle: T\n---\n")
        self.assertEqual(n.id, "real")
        self.assertNotIn("id", n.fields)

    def test_lines_without_colon_are_ignored(self):
        n = parse_node("a", "---\ntitle: T\njust words\nkind: option\n---\n")
        self.assertEqual(list(n.fields), ["title", "kind"])

    def test_serialize_collapses_newlines_in_values(self):
        self.assertIn("title: x y", serialize_node(Node("a", {"title": "x\ny"})))

    def test_serialize_skips_id_field(self):
        out = serialize_node(Node("a", {"id": "zzz", "title": "T"}))
        self.assertEqual(out, "---\nid: a\ntitle: T\n---\n## Notes\n")

    def test_crlf_normalized(self):
        self.assertEqual(parse_node("a", CANON.replace("\n", "\r\n")), parse_node("a", CANON))

    def test_missing_frontmatter_raises(self):
        for text in ("just text", "", "---\n", "---\ntitle: x\n", "\n---\ntitle: x\n---\n"):
            with self.subTest(text=text):
                with self.assertRaises(NodeFormatError):
                    parse_node("a", text)

    def test_notes_split_at_first_notes_heading_only(self):
        text = "---\nid: a\ntitle: A\n---\nbody\n\n## Notes\nfirst\n\n## Notes\nsecond\n"
        n = parse_node("a", text)
        self.assertEqual(n.details, "body")
        self.assertEqual(n.notes, "first\n\n## Notes\nsecond")
        self.assertEqual(serialize_node(n), text)

    def test_no_notes_heading_means_all_details(self):
        n = parse_node("a", "---\ntitle: A\n---\n\nonly details\n\n")
        self.assertEqual((n.details, n.notes), ("only details", ""))

    def test_empty_details_and_notes_serialize(self):
        self.assertTrue(serialize_node(Node("a", {"title": "A"})).endswith("---\n## Notes\n"))


class LoadFolderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def test_load_folder_skips_bad_files_with_warnings(self):
        write_node(self.tmp, "ok")
        (self.tmp / "Bad Name.md").write_text("---\ntitle: x\n---\n", encoding="utf-8")
        (self.tmp / "broken.md").write_text("no frontmatter here", encoding="utf-8")
        (self.tmp / "notes.txt").write_text("not a node", encoding="utf-8")
        nodes, warnings = load_folder(self.tmp)
        self.assertEqual([n.id for n in nodes], ["ok"])
        self.assertEqual(len(warnings), 2)
        self.assertTrue(any(w.startswith("Bad Name.md: ") for w in warnings), warnings)
        self.assertTrue(any(w.startswith("broken.md: ") for w in warnings), warnings)

    def test_hidden_files_ignored_without_warning(self):
        write_node(self.tmp, "ok")
        (self.tmp / ".hidden.md").write_text("---\ntitle: x\n---\n", encoding="utf-8")
        nodes, warnings = load_folder(self.tmp)
        self.assertEqual([n.id for n in nodes], ["ok"])
        self.assertEqual(warnings, [])

    def test_undecodable_file_is_skipped_with_warning(self):
        write_node(self.tmp, "ok")
        (self.tmp / "bin.md").write_bytes(b"---\ntitle: \xff\xfe\n---\n")
        nodes, warnings = load_folder(self.tmp)
        self.assertEqual([n.id for n in nodes], ["ok"])
        self.assertEqual(len(warnings), 1)
        self.assertTrue(warnings[0].startswith("bin.md: "), warnings)
        self.assertNotIn(str(self.tmp), warnings[0])

    def test_unreadable_file_warning_does_not_leak_the_path(self):
        path = write_node(self.tmp, "locked")
        write_node(self.tmp, "ok")
        denied = PermissionError(13, "Permission denied", str(path))
        with mock.patch.object(Path, "read_text", side_effect=denied):
            nodes, warnings = load_folder(self.tmp)
        self.assertEqual(nodes, [])
        self.assertEqual(len(warnings), 2)
        for warning in warnings:
            self.assertRegex(warning, r"^(locked|ok)\.md: unreadable \(PermissionError\)$")
        self.assertNotIn(str(self.tmp), "".join(warnings))

    def test_load_sets_mtime_and_reads_utf8(self):
        path = write_node(self.tmp, "ok", title="Café 日本語")
        nodes, _ = load_folder(self.tmp)
        self.assertEqual(nodes[0].title, "Café 日本語")
        self.assertEqual(nodes[0].mtime, path.stat().st_mtime)
        self.assertGreater(nodes[0].mtime, 0)

    def test_mtime_never_outruns_content(self):
        path = write_node(self.tmp, "ok")
        before = path.stat().st_mtime - 100
        os.utime(str(path), (before, before))
        real_read_text = Path.read_text

        def read_then_external_edit(p, *args, **kwargs):
            text = real_read_text(p, *args, **kwargs)
            os.utime(str(p), (before + 50, before + 50))  # an external write lands right after the read
            return text

        with mock.patch.object(Path, "read_text", read_then_external_edit):
            nodes, _ = load_folder(self.tmp)
        self.assertEqual(nodes[0].mtime, before)  # the older mtime: a later PUT gets a 409, not a silent overwrite

    def test_make_basic_loads_into_expected_tree(self):
        nodes, warnings = load_folder(make_basic(self.tmp))
        self.assertEqual(warnings, [])
        self.assertEqual(sorted(n.id for n in nodes), ["o1", "o2", "q1", "root"])
        tree = build_tree(nodes)
        self.assertEqual(tree.children["root"], ["q1"])
        self.assertEqual(tree.children["q1"], ["o1", "o2"])
        self.assertEqual(tree.orphans, set())

    def test_write_node_extra_fields_and_title_default(self):
        write_node(self.tmp, "x", mood="calm", summary="s")
        n = load_folder(self.tmp)[0][0]
        self.assertEqual(n.title, "x")
        self.assertEqual(n.fields["mood"], "calm")
        self.assertEqual(list(n.fields)[-1], "mood")


class BuildTreeTest(unittest.TestCase):
    def test_build_tree_orders_siblings_by_created_then_id(self):
        nodes = [
            root_node(),
            mk("b", created="2026-01-02T00:00:00"),
            mk("a", created="2026-01-02T00:00:00"),
            mk("c", created="2026-01-01T00:00:00"),
        ]
        tree = build_tree(nodes)
        self.assertIsInstance(tree, Tree)
        self.assertEqual(tree.root, "root")
        self.assertEqual(tree.children["root"], ["c", "a", "b"])
        self.assertEqual(tree.children["a"], [])
        self.assertEqual(tree.orphans, set())

    def test_orphan_with_missing_parent_goes_under_root_after_regular_children(self):
        nodes = [
            root_node(),
            mk("x", created="2026-03-01T00:00:00"),
            mk("lost", parent="ghost", created="2026-01-01T00:00:00"),
        ]
        tree = build_tree(nodes)
        self.assertEqual(tree.children["root"], ["x", "lost"])
        self.assertEqual(tree.orphans, {"lost"})

    def test_orphan_keeps_its_own_children_nested(self):
        nodes = [root_node(), mk("lost", parent="ghost"), mk("c", parent="lost")]
        tree = build_tree(nodes)
        self.assertEqual(tree.orphans, {"lost"})
        self.assertEqual(tree.children["root"], ["lost"])
        self.assertEqual(tree.children["lost"], ["c"])

    def test_empty_parent_on_non_root_is_orphan(self):
        tree = build_tree([root_node(), mk("n", parent="")])
        self.assertEqual(tree.orphans, {"n"})
        self.assertEqual(tree.children["root"], ["n"])

    def test_cycle_terminates(self):
        nodes = [root_node(), mk("a", parent="b"), mk("b", parent="a")]
        tree = build_tree(nodes)
        self.assertEqual(tree.orphans, {"a"})
        self.assertEqual(tree.children["root"], ["a"])
        self.assertEqual(tree.children["a"], ["b"])
        self.assertEqual(tree.children["b"], [])

    def test_cycle_breaker_is_smallest_created_then_id(self):
        nodes = [
            root_node(),
            mk("a", parent="b", created="2026-01-02T00:00:00"),
            mk("b", parent="a", created="2026-01-01T00:00:00"),
        ]
        tree = build_tree(nodes)
        self.assertEqual(tree.orphans, {"b"})
        self.assertEqual(tree.children["root"], ["b"])
        self.assertEqual(tree.children["b"], ["a"])
        self.assertEqual(tree.children["a"], [])

    def test_self_parent_is_orphan(self):
        tree = build_tree([root_node(), mk("s", parent="s")])
        self.assertEqual(tree.orphans, {"s"})
        self.assertEqual(tree.children["root"], ["s"])
        self.assertEqual(tree.children["s"], [])

    def test_root_parent_is_ignored(self):
        root = mk("root", parent="x", kind="topic")
        tree = build_tree([root, mk("x", parent="root")])
        self.assertEqual(tree.children["root"], ["x"])
        self.assertEqual(tree.children["x"], [])
        self.assertEqual(tree.orphans, set())

    def test_every_non_root_node_has_exactly_one_parent_edge(self):
        nodes = [
            root_node(),
            mk("ok", parent="root"),
            mk("lost", parent="ghost"),
            mk("self", parent="self"),
            mk("a", parent="b", created="2026-01-01T00:00:01"),
            mk("b", parent="c", created="2026-01-01T00:00:02"),
            mk("c", parent="b", created="2026-01-01T00:00:03"),
            mk("x", parent="y", created="2026-01-01T00:00:04"),
            mk("y", parent="x", created="2026-01-01T00:00:05"),
        ]
        tree = build_tree(nodes)
        listed = [child for kids in tree.children.values() for child in kids]
        self.assertEqual(sorted(listed), sorted(n.id for n in nodes if n.id != "root"))
        self.assertEqual(len(descendants(tree, "root")), len(nodes) - 1)

    def test_build_tree_without_root_raises_noroot(self):
        with self.assertRaises(NoRootError):
            build_tree([mk("a", parent="z")])
        with self.assertRaises(NoRootError):
            build_tree([])

    def test_descendants_preorder(self):
        nodes = [
            root_node(),
            mk("q1", created="2026-01-01T00:00:01"),
            mk("o1", parent="q1", created="2026-01-01T00:00:02"),
            mk("o2", parent="q1", created="2026-01-01T00:00:03"),
            mk("q2", created="2026-01-01T00:00:04"),
            mk("o3", parent="q2", created="2026-01-01T00:00:05"),
        ]
        tree = build_tree(nodes)
        self.assertEqual(descendants(tree, "root"), ["q1", "o1", "o2", "q2", "o3"])
        self.assertEqual(descendants(tree, "q1"), ["o1", "o2"])
        self.assertEqual(descendants(tree, "o1"), [])
        self.assertEqual(descendants(tree, "missing"), [])

    def test_descendants_is_loop_safe(self):
        tree = Tree(root="root", children={"root": [], "a": ["b"], "b": ["a"]}, orphans=set())
        self.assertEqual(descendants(tree, "a"), ["b"])


class SlugTest(unittest.TestCase):
    def test_slugify_unique(self):
        cases = [
            ("Share via git!", [], "share-via-git"),
            ("Share via git!", ["share-via-git"], "share-via-git-2"),
            ("Share via git!", ["share-via-git", "share-via-git-2"], "share-via-git-3"),
            ("日本語", [], "idea"),
            ("  Café  Crème ", [], "cafe-creme"),
            ("Root", ["root"], "root-2"),
        ]
        for title, taken, expected in cases:
            with self.subTest(title=title, taken=taken):
                self.assertEqual(slugify_unique(title, taken), expected)

    def test_slug_is_capped_at_48_chars_before_suffix(self):
        slug = slugify_unique("x" * 100, [])
        self.assertEqual(slug, "x" * 48)
        self.assertEqual(slugify_unique("x" * 100, [slug]), "x" * 48 + "-2")

    def test_slug_has_no_trailing_hyphen_after_cap(self):
        slug = slugify_unique("a" * 47 + " b", [])
        self.assertEqual(slug, "a" * 47)

    def test_slug_matches_slug_regex(self):
        for title in ("Hello, World!", "  --  ", "日本語", "a/b\\c", "A" * 80):
            with self.subTest(title=title):
                self.assertTrue(SLUG_RE.match(slugify_unique(title, [])))

    def test_taken_may_be_any_iterable(self):
        self.assertEqual(slugify_unique("A", iter(["a"])), "a-2")


class OutlineTest(unittest.TestCase):
    def test_render_outline_exact(self):
        nodes = [
            mk("root", parent="", title="Idea", kind="topic", status="open"),
            mk("q1", title="Which way?", kind="question", status="open", summary="pick one",
               created="2026-01-01T00:00:01"),
            mk("o1", parent="q1", title="A", status="chosen", created="2026-01-01T00:00:02"),
            mk("o2", parent="q1", title="B", status="rejected", created="2026-01-01T00:00:03"),
            mk("lost", parent="ghost", title="Lost", created="2026-01-01T00:00:04"),
        ]
        self.assertEqual(
            render_outline(nodes),
            "root [open] Idea\n"
            "  q1 [open] Which way?: pick one\n"
            "    o1 [chosen] A\n"
            "    o2 [rejected] B\n"
            "  lost [open] Lost (orphan)\n",
        )

    def test_render_outline_marks_the_focus_last_on_its_line(self):
        nodes = [
            mk("root", parent="", title="Idea", kind="topic", status="open"),
            mk("q1", title="Which way?", kind="question", summary="pick one", created="2026-01-01T00:00:01"),
            mk("o1", parent="q1", title="A", status="chosen", created="2026-01-01T00:00:02"),
            mk("lost", parent="ghost", title="Lost", created="2026-01-01T00:00:04"),
        ]
        plain = render_outline(nodes)
        self.assertEqual(render_outline(nodes, None), plain)
        self.assertEqual(render_outline(nodes, "no-such-id"), plain)
        self.assertEqual(
            render_outline(nodes, "q1"),
            "root [open] Idea\n"
            "  q1 [open] Which way?: pick one (focus)\n"
            "    o1 [chosen] A\n"
            "  lost [open] Lost (orphan)\n",
        )
        self.assertEqual(render_outline(nodes, "root").splitlines()[0], "root [open] Idea (focus)")
        self.assertEqual(render_outline(nodes, "lost").splitlines()[-1], "  lost [open] Lost (orphan) (focus)")

    def test_render_outline_without_root_raises(self):
        with self.assertRaises(NoRootError):
            render_outline([mk("a", parent="z")])


class WriteValidationTest(unittest.TestCase):
    """The checks shared by the server's write API and `import` before text becomes a node file."""

    def test_valid_field_key_accepts_plain_keys(self):
        for key in ("title", "mood", "my key", "ünï", "a-b_c.d", "k1"):
            self.assertTrue(valid_field_key(key), key)

    def test_valid_field_key_rejects_keys_that_would_not_survive_a_reload(self):
        for key in ("", " ", " lead", "trail ", "a:b", ":", "x\nid: root", "a\rb", "a\r\nb", "a\nb", "\n"):
            self.assertFalse(valid_field_key(key), repr(key))

    def test_valid_field_keys_read_back_as_themselves(self):
        for key in ("title", "my key", "a-b.c"):
            node = parse_node("a", serialize_node(Node("a", {key: "v"})))
            self.assertEqual(list(node.fields), [key])

    def test_normalize_newlines(self):
        self.assertEqual(normalize_newlines("a\r\nb\rc\nd"), "a\nb\nc\nd")
        self.assertEqual(normalize_newlines("\r\r\n\n"), "\n\n\n")
        self.assertEqual(normalize_newlines("plain"), "plain")

    def test_has_notes_heading_matches_only_the_whole_line(self):
        self.assertTrue(has_notes_heading("## Notes"))
        self.assertTrue(has_notes_heading("intro\n## Notes\nmore"))
        for details in ("", "mention ## Notes inline", "### Notes", "## Notes extra", " ## Notes", "## notes"):
            self.assertFalse(has_notes_heading(details), repr(details))

    def test_a_details_without_the_heading_keeps_its_notes_after_a_reload(self):
        node = parse_node("a", serialize_node(Node("a", {"title": "T"}, "intro\n---\n## Notes extra", "mine")))
        self.assertEqual((node.details, node.notes), ("intro\n---\n## Notes extra", "mine"))


if __name__ == "__main__":
    unittest.main()
