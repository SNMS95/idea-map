import json
import os
import random
import re
import shutil
import stat
import subprocess
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path
from typing import Dict, List, Optional
from unittest import mock

from ideamap_lib import share
from ideamap_lib.nodes import Node, clean_value, load_folder, normalize_newlines, serialize_node
from ideamap_lib.share import ShareError, data_block_text, export_folder, import_file
from tests.helpers import EXAMPLE, make_basic, run_main, symlink_or_skip, write_node

HOSTILE = "</script><!-- <script> $& \\1 \\\\ ' \" é 日本"  # `<!--` + `<script>` with no `-->` is deliberate
SKELETON = (
    '<!doctype html>\n<html><head><meta charset="utf-8"></head><body>\n'
    '<script type="application/json" id="ideamap-data">null</script>\n'
    '%s\n</body></html>\n'
)
APP_ROOT = Path(__file__).resolve().parent.parent / "skills" / "ideamap" / "app"
SCRIPTS = ["vendor/d3.min.js", "model.js", "store.js", "ui.js"]
DOUBLE_ESCAPE = re.compile(r"<!--(?:(?!-->).)*?<script[\s/>]", re.IGNORECASE | re.DOTALL)


def page_with(data_text: str) -> str:
    return (
        '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app"></div>\n'
        '<script type="application/json" id="ideamap-data">%s</script>\n'
        '<script>/* the app */</script></body></html>\n' % data_text
    )


def node_json(node_id: str, parent: str = "root", **extra: object) -> dict:
    fields = {"title": node_id, "parent": parent, "kind": "option", "created": "2026-01-01T00:00:00"}
    return {"id": node_id, "fields": fields, "details": "", "notes": "", **extra}


def good_data(**changes: object) -> dict:
    data = {"format": 1, "slug": "demo", "nodes": [node_json("root", parent=""), node_json("a")]}  # type: dict
    data.update(changes)
    return data


def listing(root: Path) -> List[str]:
    """Every path under `root` (relative, sorted), so a test can prove nothing was created or removed."""
    return sorted(str(p.relative_to(root)) for p in Path(root).rglob("*"))


def contents(folder: Path) -> Dict[str, bytes]:
    return {p.name: p.read_bytes() for p in sorted(Path(folder).iterdir()) if p.is_file()}


class PageParser(HTMLParser):
    """Collects what an HTML parser sees: script tags, their attributes and their bodies."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.script_starts = 0
        self.script_ends = 0
        self.bodies = []  # type: List[str]
        self.attrs = []  # type: List[tuple]
        self._in_script = False
        self._buf = []  # type: List[str]

    def handle_starttag(self, tag, attrs):
        self.attrs.extend((tag, k, v) for k, v in attrs)
        if tag == "script":
            self.script_starts += 1
            self._in_script, self._buf = True, []

    def handle_endtag(self, tag):
        if tag == "script":
            self.script_ends += 1
            self.bodies.append("".join(self._buf))
            self._in_script = False

    def handle_data(self, data):
        if self._in_script:
            self._buf.append(data)


class ExportCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        previous = os.getcwd()
        self.addCleanup(os.chdir, previous)
        os.chdir(self.tmp)  # default outputs and ./brainstorms land in the temp dir
        self.folder = self.tmp / "demo"
        self.folder.mkdir()
        make_basic(self.folder)

    def export_text(self, **kwargs: object) -> str:
        out = export_folder(self.folder, self.tmp / "out.html", **kwargs)
        return out.read_text(encoding="utf-8")

    def fake_app(self, files: Dict[str, str], index: Optional[str] = None) -> Path:
        """A minimal app dir (index.html + `files`) to patch in for share.APP_DIR."""
        app = self.tmp / "app"
        app.mkdir(exist_ok=True)
        refs = "".join('<script src="%s"></script>' % name for name in files)
        (app / "index.html").write_text(index if index is not None else SKELETON % refs, encoding="utf-8")
        for name, text in files.items():
            (app / name).parent.mkdir(parents=True, exist_ok=True)
            (app / name).write_text(text, encoding="utf-8")
        return app

    def export_with_app(self, app: Path) -> str:
        with mock.patch.object(share, "APP_DIR", app):
            return export_folder(self.folder, self.tmp / "fake.html", overwrite=True).read_text(encoding="utf-8")


class ExportTests(ExportCase):
    def test_export_inlines_every_script(self):
        text = self.export_text()
        parser = PageParser()
        parser.feed(text)
        # judged by what an HTML parser sees: the inlined comments in model.js/store.js mention '<script src=...>'
        self.assertEqual([a for a in parser.attrs if a[1] == "src"], [])
        self.assertEqual(parser.attrs.count(("script", "id", "ideamap-data")), 1)
        self.assertIn("d3js.org", text)
        positions = []
        for name in SCRIPTS:
            body = (APP_ROOT / name).read_text(encoding="utf-8")
            body = re.sub(r"</(script)", r"<\\/\1", body, flags=re.IGNORECASE)
            self.assertIn("<script>" + body + "</script>", text, name)
            positions.append(text.index("<script>" + body))
        self.assertEqual(positions, sorted(positions), "scripts must keep their order")
        self.assertLess(text.index('id="ideamap-data"'), positions[0])

    def test_export_is_one_self_contained_utf8_file(self):
        out = export_folder(self.folder, self.tmp / "out.html")
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir() if p.suffix == ".html"), ["out.html"])
        parser = PageParser()
        parser.feed(out.read_text(encoding="utf-8"))
        for tag, key, value in parser.attrs:
            self.assertNotEqual(key, "src", "no tag may load a file")
            if key == "href":
                self.assertTrue((value or "").startswith("data:"), value)
        self.assertIn("…", out.read_text(encoding="utf-8"))  # ui.js has literal non-ASCII text
        out.read_bytes().decode("utf-8")

    def test_data_block_shape(self):
        write_node(self.folder, "hostile", parent="q1", title='Plan: A # "B"', details=HOSTILE, notes="n", extra="x")
        text = self.export_text()
        start = text.index('<script type="application/json" id="ideamap-data">') + len(
            '<script type="application/json" id="ideamap-data">')
        data = json.loads(text[start:text.index("</script>", start)])
        self.assertEqual(list(data), ["format", "slug", "nodes"])
        self.assertEqual((data["format"], data["slug"]), (1, "demo"))
        nodes, _ = load_folder(self.folder)
        self.assertEqual(data["nodes"], [n.to_json(with_mtime=False) for n in nodes])
        self.assertEqual(list(data["nodes"][0]), ["id", "fields", "details", "notes"])

    def test_roundtrip_hostile_text(self):
        write_node(self.folder, "hostile", parent="q1", title='Plan: A # "B"', details=HOSTILE, notes=HOSTILE,
                   summary=HOSTILE)
        before, _ = load_folder(self.folder)
        out = export_folder(self.folder, self.tmp / "out.html")
        target = self.tmp / "copy"
        self.assertEqual(import_file(out, target), target)
        after, warnings = load_folder(target)
        self.assertEqual(warnings, [])
        self.assertEqual([n.to_json(False) for n in after], [n.to_json(False) for n in before])
        self.assertEqual(sorted(p.name for p in target.iterdir()), sorted(p.name for p in self.folder.iterdir()))
        hostile = next(n for n in after if n.id == "hostile")
        self.assertEqual((hostile.title, hostile.details, hostile.notes), ('Plan: A # "B"', HOSTILE, HOSTILE))

    def test_roundtrip_of_the_example_is_byte_identical(self):
        out = export_folder(EXAMPLE, self.tmp / "example.html")
        target = self.tmp / "example-copy"
        import_file(out, target)
        self.assertEqual(contents(target), contents(EXAMPLE))

    def test_exported_page_has_exactly_one_closing_script_per_script_open(self):
        write_node(self.folder, "hostile", parent="q1", details=HOSTILE, notes="</SCRIPT >" + HOSTILE)
        parser = PageParser()
        parser.feed(self.export_text())
        parser.close()
        self.assertEqual((parser.script_starts, parser.script_ends), (5, 5))  # d3, model, store, ui, data
        data_block, bodies = parser.bodies[0], parser.bodies[1:]
        self.assertNotIn("<", data_block)
        self.assertIn("hostile", data_block)
        self.assertEqual(len(bodies), 4)
        for name, body in zip(SCRIPTS, bodies):
            self.assertIsNone(DOUBLE_ESCAPE.search(body), name + ": a '<!--' + '<script' would swallow </script>")
            self.assertIsNone(re.search(r"</script", body, re.IGNORECASE), name)

    def test_export_excludes_runtime_files(self):
        (self.folder / ".ideamap-log").write_text('{"action": "SECRET-LOG"}\n', encoding="utf-8")
        (self.folder / ".ideamap-server").write_text('{"pid": 4242, "token": "SECRET-SERVER"}', encoding="utf-8")
        (self.folder / ".ideamap-seen").write_text("SECRET-SEEN", encoding="utf-8")
        (self.folder / ".q1.md.tmp").write_text("SECRET-TEMP", encoding="utf-8")
        (self.folder / "stray.txt").write_text("SECRET-STRAY", encoding="utf-8")
        text = self.export_text()
        for secret in ("SECRET-LOG", "SECRET-SERVER", "SECRET-SEEN", "SECRET-TEMP", "SECRET-STRAY", "4242"):
            self.assertNotIn(secret, text)

    def test_export_default_name_and_dash_o(self):
        out = export_folder(self.folder)
        self.assertEqual(out, Path("demo.html"))
        self.assertTrue((self.tmp / "demo.html").is_file())
        elsewhere = self.tmp / "sub" / "named.html"
        elsewhere.parent.mkdir()
        self.assertEqual(export_folder(self.folder, elsewhere), elsewhere)
        self.assertTrue(elsewhere.is_file())
        self.assertEqual(sorted(p.name for p in self.tmp.glob("*.html")), ["demo.html"])

    def test_export_slug_is_the_folder_name_made_valid(self):
        odd = self.tmp / "My Brain Storm!"
        odd.mkdir()
        make_basic(odd)
        out = export_folder(odd)
        self.assertEqual(out, Path("my-brain-storm.html"))
        self.assertEqual(import_file(out, self.tmp / "back"), self.tmp / "back")
        self.assertIn('"slug":"my-brain-storm"', out.read_text(encoding="utf-8"))
        self.assertEqual(export_folder(self.folder / ".." / "demo" / ".", self.tmp / "dots.html"), self.tmp / "dots.html")
        self.assertIn('"slug":"demo"', (self.tmp / "dots.html").read_text(encoding="utf-8"))

    def test_export_refuses_to_overwrite_an_existing_file_unless_told(self):
        out = self.tmp / "out.html"
        out.write_text("PRECIOUS (a page with edits made in the browser)", encoding="utf-8")
        with self.assertRaisesRegex(ShareError, "already exists"):
            export_folder(self.folder, out)
        self.assertEqual(out.read_text(encoding="utf-8"), "PRECIOUS (a page with edits made in the browser)")
        self.assertEqual(export_folder(self.folder, out, overwrite=True), out)
        self.assertIn('id="ideamap-data"', out.read_text(encoding="utf-8"))
        self.assertEqual([p.name for p in self.tmp.iterdir() if p.name.endswith(".tmp")], [])

    def test_export_error_paths_leave_nothing_behind(self):
        before = listing(self.tmp)
        with self.assertRaisesRegex(ShareError, "not a folder"):
            export_folder(self.tmp / "nope", self.tmp / "out.html")
        with self.assertRaisesRegex(ShareError, "cannot write"):
            export_folder(self.folder, self.tmp / "missing-dir" / "out.html")
        (self.folder / "root.md").unlink()
        with self.assertRaisesRegex(ShareError, "no root.md"):
            export_folder(self.folder, self.tmp / "out.html")
        self.assertEqual(listing(self.tmp), [p for p in before if p != "demo/root.md"])

    def test_export_reports_skipped_files_and_still_exports_the_rest(self):
        write_node(self.folder, "Bad_Name", parent="q1")
        (self.folder / "broken.md").write_text("no frontmatter", encoding="utf-8")
        warnings = []  # type: List[str]
        out = export_folder(self.folder, self.tmp / "out.html", warn=warnings.append)
        self.assertEqual(len(warnings), 2)
        self.assertTrue(any(w.startswith("Bad_Name.md") for w in warnings))
        self.assertTrue(any(w.startswith("broken.md") for w in warnings))
        text = out.read_text(encoding="utf-8")
        self.assertNotIn("Bad_Name", text)
        self.assertEqual([n.id for n in load_folder(import_file(out, self.tmp / "back"))[0]], ["o1", "o2", "q1", "root"])

    def test_export_applies_the_same_caps_as_import(self):
        before = listing(self.tmp)
        with mock.patch.object(share, "MAX_NODES", 3):
            with self.assertRaisesRegex(ShareError, "more than 3 ideas"):
                export_folder(self.folder, self.tmp / "out.html")
        with mock.patch.object(share, "MAX_DATA_BYTES", 200):
            with self.assertRaisesRegex(ShareError, "too large"):
                export_folder(self.folder, self.tmp / "out.html")
        self.assertEqual(listing(self.tmp), before)

    def test_template_failures_are_share_errors(self):
        good = {"a.js": "var a = 1;"}
        (self.tmp / "outside.js").write_text("var outside = 1;", encoding="utf-8")
        app = self.fake_app(good, SKELETON % '<script src="a.js"></script><script src="gone.js"></script>')
        with mock.patch.object(share, "APP_DIR", app):
            with self.assertRaisesRegex(ShareError, "gone.js"):
                export_folder(self.folder, self.tmp / "o.html")
        indexes = {
            "no data placeholder": "<html><script src=\"a.js\"></script></html>",
            "two data placeholders": SKELETON % '<script src="a.js"></script>' + SKELETON % "",
            "a script that cannot be inlined": SKELETON % '<script src="a.js"></script><script src="a.js" defer></script>',
            "an absolute url": SKELETON % '<script src="https://example.com/x.js"></script>',
            "an absolute path": SKELETON % '<script src="/etc/hosts"></script>',
            "a path leaving the app": SKELETON % '<script src="../outside.js"></script>',
        }
        for label, index in indexes.items():
            with self.subTest(label):
                app = self.fake_app(good, index)
                with mock.patch.object(share, "APP_DIR", app):
                    with self.assertRaises(ShareError):
                        export_folder(self.folder, self.tmp / "o.html")
        self.assertFalse((self.tmp / "o.html").exists())

    def test_script_bodies_are_inlined_verbatim_and_cannot_close_the_tag(self):
        body = 'var s = "\\1 $& $1 \\\\"; // </script> </SCRIPT\t> </Script/> é\nvar t = "<\\/script>";'
        text = self.export_with_app(self.fake_app({"a.js": body}))
        expected = 'var s = "\\1 $& $1 \\\\"; // <\\/script> <\\/SCRIPT\t> <\\/Script/> é\nvar t = "<\\/script>";'
        self.assertIn("<script>" + expected + "</script>", text)
        parser = PageParser()
        parser.feed(text)
        self.assertEqual((parser.script_starts, parser.script_ends), (2, 2))

    def test_a_script_that_would_swallow_the_closing_tag_is_refused(self):
        for body in ("var a = '<!-- <script>';", "x = /<!--/; y = '\n<SCRIPT ';", "<!--\n<script\t", "/*<!-- <script/>*/",
                     "var a = '<!-- <script> -->';"):  # the last one is safe in a real tokenizer, but the rule is conservative
            with self.subTest(body):
                with mock.patch.object(share, "APP_DIR", self.fake_app({"a.js": body})):
                    with self.assertRaisesRegex(ShareError, "a.js"):
                        export_folder(self.folder, self.tmp / "o.html")
        self.assertFalse((self.tmp / "o.html").exists())

    def test_scripts_that_cannot_swallow_the_closing_tag_are_accepted(self):
        for body in ("x = /<!--(?:-?>|[\\s\\S]*?(?:-->|$))/;", "a = '<!-->'; b = '<script>';",
                     "a = '<!--->'; b = '<script>';", "a = '<!-- <scripts>';", "a = '<script>' + '<!--';",
                     "a = '<!-- <script' + '>'"):
            with self.subTest(body):
                self.assertIn(body, self.export_with_app(self.fake_app({"a.js": body})))

    def test_data_block_matches_the_browsers_dataBlockText(self):
        if shutil.which("node") is None:
            self.skipTest("node is not installed")
        nodes = [
            {"id": "root", "fields": {"title": "T </script><!-- <script>", "kind": "topic"}, "details": "a\nb\t\"q\" \\ /",
             "notes": "\x01\x1f </SCRIPT> ' $&"},
            {"id": "x", "fields": {}, "details": "", "notes": ""},
        ]
        script = (
            "const M = require(process.argv[1]);"
            "const d = JSON.parse(process.argv[2]);"
            "process.stdout.write(M.dataBlockText(d.slug, d.nodes));"
        )
        js = subprocess.run(
            ["node", "-e", script, str(APP_ROOT / "model.js"), json.dumps({"slug": "s", "nodes": nodes})],
            check=True, stdout=subprocess.PIPE, encoding="utf-8",
        ).stdout
        py = data_block_text("s", [Node(n["id"], n["fields"], n["details"], n["notes"]) for n in nodes])
        self.assertEqual(py, js)
        self.assertNotIn("<", py)
        pages = {"x": {"written": "", "top": "<main>é", "body": "<p>a</p>", "bottom": "</main>"}}
        js = subprocess.run(
            ["node", "-e", script.replace("d.nodes)", "d.nodes, d.pages)"), str(APP_ROOT / "model.js"),
             json.dumps({"slug": "s", "nodes": [], "pages": pages})], check=True, stdout=subprocess.PIPE, encoding="utf-8",
        ).stdout
        self.assertEqual(json.loads(data_block_text("s", [], pages)), json.loads(js))
        self.assertNotIn("<", js)


class ExportTempFileTests(ExportCase):
    """`export --overwrite` writes a temp file first: a symlink planted at a guessable name is never written through."""

    PLANTED = (".out.html.ideamap-tmp", ".out.html.tmp", "out.html.tmp", ".out.html.new", "out.html~")

    def setUp(self):
        super().setUp()
        outside = tempfile.TemporaryDirectory()
        self.addCleanup(outside.cleanup)
        self.victim = Path(outside.name) / "victim.txt"
        self.victim.write_bytes(b"precious user data\n")
        self.out = self.tmp / "out.html"
        self.out.write_text("an older export", encoding="utf-8")

    def plant(self):
        for name in self.PLANTED:
            symlink_or_skip(self.victim, self.tmp / name)

    def test_overwrite_does_not_write_through_a_symlink_at_a_guessable_temp_name(self):
        self.plant()
        code, out, err = run_main(["export", self.folder, "-o", self.out, "--overwrite"])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(out, "%s\n" % self.out)
        self.assertEqual(self.victim.read_bytes(), b"precious user data\n")
        self.assertIn('id="ideamap-data"', self.out.read_text(encoding="utf-8"))
        self.assertFalse(self.out.is_symlink())

    def test_overwrite_replaces_a_symlinked_output_without_touching_its_target(self):
        self.out.unlink()
        symlink_or_skip(self.victim, self.out)
        self.assertEqual(export_folder(self.folder, self.out, overwrite=True), self.out)
        self.assertEqual(self.victim.read_bytes(), b"precious user data\n")
        self.assertFalse(self.out.is_symlink())
        self.assertIn('id="ideamap-data"', self.out.read_text(encoding="utf-8"))

    def test_the_temp_file_is_hidden_and_leaves_nothing_behind(self):
        names = []
        real_replace = os.replace

        def spy(src, dst):
            names.append(os.path.basename(src))
            real_replace(src, dst)

        with mock.patch("os.replace", side_effect=spy):
            export_folder(self.folder, self.out, overwrite=True)
            export_folder(self.folder, self.out, overwrite=True)
        self.assertEqual(len(set(names)), 2)
        for name in names:
            self.assertTrue(name.startswith("."), name)
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()), ["demo", "out.html"])

    def test_a_failed_overwrite_keeps_the_old_page_and_leaves_no_temp_file(self):
        with mock.patch("os.replace", side_effect=OSError("boom")):
            with self.assertRaises(ShareError):
                export_folder(self.folder, self.out, overwrite=True)
        self.assertEqual(self.out.read_text(encoding="utf-8"), "an older export")
        self.assertEqual(sorted(p.name for p in self.tmp.iterdir()), ["demo", "out.html"])

    def test_the_page_keeps_the_mode_the_umask_gives_it(self):
        for umask, expected in ((0o022, 0o644), (0o027, 0o640)):
            with self.subTest(umask=oct(umask)):
                self.addCleanup(os.umask, os.umask(umask))
                self.out.unlink()
                export_folder(self.folder, self.out)  # without --overwrite
                self.assertEqual(stat.S_IMODE(self.out.stat().st_mode), expected)
                export_folder(self.folder, self.out, overwrite=True)
                mode = stat.S_IMODE(self.out.stat().st_mode)
                self.assertEqual(mode, expected)
                self.assertEqual(mode & 0o002, 0)  # not world-writable, and not forced to 0600


STAMP = "<!-- written 2026-12-16T10:00:00 -->\n"


def block_of(text: str) -> dict:
    start = text.index(share.DATA_OPEN) + len(share.DATA_OPEN)
    return json.loads(text[start:text.index("</script>", start)])


class ExportPagesTests(ExportCase):
    """Write-ups (``pages/<id>.html``) travel in the exported file, with the work log as it was then."""

    def write_page(self, node_id: str, text: str) -> None:
        (self.folder / "pages").mkdir(exist_ok=True)
        (self.folder / "pages" / (node_id + ".html")).write_text(text, encoding="utf-8")

    def test_a_write_up_is_exported_whole_and_only_where_there_is_one(self):
        self.write_page("o1", STAMP + '<h2>In short</h2><p>Ok. <a href="/page/o2">o2</a></p><script>bad()</script>')
        self.write_page("ghost", "<p>x</p>")
        (self.folder / "history").mkdir()
        (self.folder / "history" / "o1.md").write_text("- 2026-12-16 11:00 \u00b7 abc \u00b7 ran it\n", encoding="utf-8")
        pages = block_of(self.export_text())["pages"]
        self.assertEqual(list(pages), ["o1"])
        page = pages["o1"]
        self.assertEqual(list(page), ["written", "top", "body", "bottom"])
        self.assertEqual(page["written"], "2026-12-16T10:00:00")
        self.assertEqual(page["body"], '<h2>In short</h2><p>Ok. <a href="/page/o2">o2</a></p>')
        self.assertTrue(page["top"].startswith("<!doctype html>"))
        self.assertIn("default-src 'none'", page["top"])
        self.assertNotIn("href", page["top"])
        self.assertIn("ran it", page["bottom"])
        self.assertTrue(page["bottom"].endswith("</html>\n"))

    def test_a_page_that_cannot_be_read_is_reported_and_left_out(self):
        self.write_page("o2", "x" * (share.pages.MAX_PAGE + 1))
        warnings = []
        text = self.export_text(warn=warnings.append)
        self.assertNotIn("pages", block_of(text))
        self.assertEqual(warnings, ["pages/o2.html: over 512 KiB; left out"])

    def test_a_round_trip_gives_the_same_page(self):
        self.write_page("o1", STAMP + "<h2>In short</h2><p>a &lt; b</p>\n")
        self.write_page("q1", "<p>no date</p>")
        target = import_file(export_folder(self.folder, self.tmp / "out.html"), self.tmp / "copy")
        self.assertEqual((target / "pages" / "o1.html").read_text(encoding="utf-8"), STAMP + "<h2>In short</h2><p>a &lt; b</p>\n")
        self.assertEqual((target / "pages" / "q1.html").read_text(encoding="utf-8"), "<p>no date</p>")
        self.assertEqual(sorted(p.name for p in target.iterdir()), ["o1.md", "o2.md", "pages", "q1.md", "root.md"])
        again = export_folder(target, self.tmp / "again.html")
        self.assertEqual(block_of(again.read_text(encoding="utf-8"))["pages"],
                         block_of((self.tmp / "out.html").read_text(encoding="utf-8"))["pages"])


class ImportCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        previous = os.getcwd()
        self.addCleanup(os.chdir, previous)
        os.chdir(self.tmp)
        self.target = self.tmp / "work" / "target"

    def html(self, data: object, name: str = "in.html") -> Path:
        path = self.tmp / name
        path.write_text(page_with(data if isinstance(data, str) else json.dumps(data).replace("</", "\\u003c/")), encoding="utf-8")
        return path

    def assert_refused(self, data: object, pattern: str = "", target: Optional[Path] = None) -> None:
        """import_file raises ShareError and the temp tree (outside the input page) is exactly as it was."""
        path = self.html(data)
        before = listing(self.tmp)
        with self.assertRaisesRegex(ShareError, pattern):
            import_file(path, target or self.target)
        self.assertEqual(listing(self.tmp), before)


class ImportDefaultTargetTests(ImportCase):
    """`import` without a folder writes into ./brainstorms/<slug>: a symlink planted there must not lead it elsewhere."""

    def setUp(self):
        super().setUp()
        self.brainstorms = self.tmp / "brainstorms"
        self.brainstorms.mkdir()
        self.outside = self.tmp / "outside"
        self.outside.mkdir()
        self.page = self.html(good_data(slug="ex"))

    def contents(self, folder):
        return {p.name: p.read_bytes() for p in folder.iterdir()}

    def test_a_symlinked_slug_folder_is_refused_and_the_overwrite_does_not_reach_the_outside_folder(self):
        (self.outside / "keep.md").write_text("keep", encoding="utf-8")
        (self.outside / "notes.md").write_text("notes", encoding="utf-8")
        symlink_or_skip(self.outside, self.brainstorms / "ex")
        before = self.contents(self.outside)
        code, out, err = run_main(["import", self.page, "--overwrite"])
        self.assertEqual((code, out), (2, ""))  # it used to exit 0 and leave only root.md outside
        self.assertTrue(err.startswith("error: "), err)
        self.assertIn("symlink", err)
        self.assertIn("brainstorms/ex", err)
        self.assertEqual(self.contents(self.outside), before)

    def test_it_is_refused_without_overwrite_too_and_nothing_is_written_outside(self):
        (self.outside / "notes.txt").write_text("not an idea file", encoding="utf-8")
        symlink_or_skip(self.outside, self.brainstorms / "ex")
        code, out, err = run_main(["import", self.page])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("symlink", err)
        self.assertEqual(sorted(self.contents(self.outside)), ["notes.txt"])  # no root.md went outside

    def test_a_dangling_symlink_is_refused_and_its_target_is_not_created(self):
        symlink_or_skip(self.tmp / "nowhere", self.brainstorms / "ex")
        with self.assertRaisesRegex(ShareError, "symlink"):
            import_file(self.page)
        self.assertFalse((self.tmp / "nowhere").exists())

    def test_a_symlinked_brainstorms_folder_is_refused_too(self):
        real = self.tmp / "real-brainstorms"
        real.mkdir()
        self.brainstorms.rmdir()
        symlink_or_skip(real, self.brainstorms)
        code, out, err = run_main(["import", self.page, "--overwrite"])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("symlink", err)
        self.assertEqual(list(real.iterdir()), [])

    def test_the_refusal_is_the_same_through_import_file(self):
        symlink_or_skip(self.outside, self.brainstorms / "ex")
        with self.assertRaisesRegex(ShareError, r"brainstorms/ex is a symlink"):
            import_file(self.page, None, True)
        self.assertEqual(list(self.outside.iterdir()), [])

    def test_an_explicit_symlinked_folder_still_works_without_overwrite(self):
        # chosen: a plain import through a link the caller named is fine (it only adds idea files to an
        # empty or new target, and refuses a folder that already holds .md files); --overwrite is another matter
        real = self.tmp / "real"
        real.mkdir()
        link = self.tmp / "link"
        symlink_or_skip(real, link)
        self.assertEqual(import_file(self.page, link), link)
        self.assertEqual(sorted(p.name for p in real.iterdir()), ["a.md", "root.md"])
        other_real = self.tmp / "other-real"
        other_real.mkdir()
        other_link = self.tmp / "other-link"
        symlink_or_skip(other_real, other_link)
        code, out, err = run_main(["import", self.page, other_link])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(out, "%s\n" % other_link)
        self.assertEqual(sorted(p.name for p in other_real.iterdir()), ["a.md", "root.md"])
        with self.assertRaisesRegex(ShareError, "overwrite"):  # the existing refusal for a folder with idea files
            import_file(self.page, link)

    def test_overwrite_never_goes_through_an_explicit_symlinked_folder(self):
        real = self.tmp / "real"
        real.mkdir()
        (real / "keep.md").write_text("keep", encoding="utf-8")
        (real / "notes.md").write_text("notes", encoding="utf-8")
        link = self.tmp / "link"
        symlink_or_skip(real, link)
        before = self.contents(real)
        with self.assertRaisesRegex(ShareError, r"refusing to overwrite through a symlink: .*link; pass the real folder"):
            import_file(self.page, link, overwrite=True)
        code, out, err = run_main(["import", self.page, "link", "--overwrite"])
        self.assertEqual((code, out), (2, ""))
        self.assertEqual(err, "error: refusing to overwrite through a symlink: link; pass the real folder\n")
        self.assertEqual(self.contents(real), before)  # keep.md and notes.md are still there

    def test_overwrite_through_a_dangling_explicit_link_is_refused_and_creates_nothing(self):
        link = self.tmp / "link"
        symlink_or_skip(self.tmp / "nowhere", link)
        with self.assertRaisesRegex(ShareError, "refusing to overwrite through a symlink"):
            import_file(self.page, link, overwrite=True)
        self.assertFalse((self.tmp / "nowhere").exists())

    def test_overwrite_into_an_explicit_real_folder_works_as_before(self):
        real = self.tmp / "real"
        real.mkdir()
        (real / "a.md").write_text("old", encoding="utf-8")
        (real / "notes.txt").write_text("not an idea file", encoding="utf-8")
        code, out, err = run_main(["import", self.page, real, "--overwrite"])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(out, "%s\n" % real)
        self.assertEqual(sorted(p.name for p in real.iterdir()), ["a.md", "notes.txt", "root.md"])
        self.assertNotEqual((real / "a.md").read_text(encoding="utf-8"), "old")
        # a relative path and a trailing slash are still a real folder
        code, out, err = run_main(["import", self.page, "real/", "--overwrite"])
        self.assertEqual((code, err), (0, ""))

    def test_the_retry_that_the_old_message_suggested_is_refused(self):
        # the old message said "name the folder to import into explicitly": exactly this command
        (self.outside / "keep.md").write_text("keep", encoding="utf-8")
        symlink_or_skip(self.outside, self.brainstorms / "ex")
        before = self.contents(self.outside)
        code, out, err = run_main(["import", self.page, "brainstorms/ex", "--overwrite"])
        self.assertEqual((code, out), (2, ""))  # it used to exit 0 and leave only root.md outside
        self.assertIn("refusing to overwrite through a symlink: brainstorms/ex", err)
        self.assertEqual(self.contents(self.outside), before)

    def test_the_default_target_refusal_never_tells_anyone_to_retry_through_the_link(self):
        wording = (r"^%s is a symlink, so import refuses it \(a repository you did not write could point it anywhere\)\. "
                   r"Ask the user for a different folder that is not this link\.$")
        symlink_or_skip(self.outside, self.brainstorms / "ex")
        dangling_dir = self.tmp / "other-brainstorms"
        for name, setup in (("slug folder", None), ("dangling slug folder", "dangling"), ("brainstorms", "brainstorms")):
            with self.subTest(name):
                if setup == "dangling":
                    (self.brainstorms / "ex").unlink()
                    symlink_or_skip(self.tmp / "nowhere", self.brainstorms / "ex")
                elif setup == "brainstorms":
                    (self.brainstorms / "ex").unlink()
                    self.brainstorms.rmdir()
                    dangling_dir.mkdir()
                    symlink_or_skip(dangling_dir, self.brainstorms)
                named = "brainstorms" if setup == "brainstorms" else "brainstorms/ex"
                for overwrite in (False, True):
                    with self.assertRaises(ShareError) as caught:
                        import_file(self.page, None, overwrite)
                    message = str(caught.exception)
                    self.assertRegex(message, wording % re.escape(named))
                    self.assertNotIn("explicitly", message)  # the old wording
                    self.assertNotIn("name the folder", message)
                    self.assertNotIn(str(self.tmp), message)  # relative path only
                code, out, err = run_main(["import", self.page, "--overwrite"])
                self.assertEqual((code, out), (2, ""))
                self.assertEqual(err, "error: " + message + "\n")
    def test_a_normal_default_import_still_works_and_overwrites_a_real_folder(self):
        self.assertEqual(import_file(self.page), Path("brainstorms") / "ex")
        self.assertEqual(sorted(p.name for p in (self.brainstorms / "ex").iterdir()), ["a.md", "root.md"])
        (self.brainstorms / "ex" / "a.md").write_text("changed", encoding="utf-8")
        (self.brainstorms / "ex" / "keep.txt").write_text("mine", encoding="utf-8")
        code, out, err = run_main(["import", self.page, "--overwrite"])
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(out, "brainstorms/ex\n")
        self.assertNotEqual((self.brainstorms / "ex" / "a.md").read_text(encoding="utf-8"), "changed")
        self.assertEqual((self.brainstorms / "ex" / "keep.txt").read_text(encoding="utf-8"), "mine")

    def test_a_missing_brainstorms_folder_is_fine(self):
        self.brainstorms.rmdir()
        self.assertEqual(import_file(self.page), Path("brainstorms") / "ex")
        self.assertTrue((self.brainstorms / "ex" / "root.md").is_file())


class ImportTests(ImportCase):
    def test_import_writes_canonical_files_and_returns_the_folder(self):
        data = good_data()
        data["nodes"][1]["fields"]["note-key"] = "v"
        data["nodes"][1]["details"] = "Details"
        data["nodes"][1]["notes"] = "Mine"
        self.assertEqual(import_file(self.html(data), self.target), self.target)
        self.assertEqual(sorted(p.name for p in self.target.iterdir()), ["a.md", "root.md"])
        expected = serialize_node(Node("a", data["nodes"][1]["fields"], "Details", "Mine"))
        self.assertEqual((self.target / "a.md").read_text(encoding="utf-8"), expected)
        self.assertEqual(load_folder(self.target)[1], [])

    def test_import_default_folder_is_brainstorms_slug(self):
        self.assertEqual(import_file(self.html(good_data(slug="my-idea"))), Path("brainstorms") / "my-idea")
        self.assertTrue((self.tmp / "brainstorms" / "my-idea" / "root.md").is_file())

    def test_import_accepts_js_style_block(self):
        compact = (
            '{"format":1,"slug":"js","nodes":[{"id":"root","fields":{"title":"T","kind":"topic"},"details":"",'
            '"notes":"<\\/script> and \\u003c!-- \\u003cscript>"},{"id":"a","fields":{"title":"A","parent":"root"},'
            '"details":"x \\u003c y","notes":"","mtime":12.5,"extra":[1]}],"unknown":true}'
        )
        out = import_file(self.html(compact), self.target)
        nodes = {n.id: n for n in load_folder(out)[0]}
        self.assertEqual(nodes["root"].notes, "</script> and <!-- <script>")
        self.assertEqual(nodes["a"].details, "x < y")
        self.assertEqual(nodes["a"].fields, {"title": "A", "parent": "root"})

    def test_import_accepts_an_unescaped_older_block(self):
        text = '{"format": 1, "slug": "old", "nodes": [{"id": "root", "fields": {}, "details": "a < b <!-- c", "notes": ""}]}'
        out = import_file(self.html(text), self.target)
        self.assertEqual(load_folder(out)[0][0].details, "a < b <!-- c")

    def test_import_is_tolerant_of_nodes_missing_fields_details_or_notes(self):
        data = good_data(nodes=[{"id": "root"}, {"id": "a", "fields": {"title": "A"}}, {"id": "b", "notes": "n"}])
        out = import_file(self.html(data), self.target)
        nodes = {n.id: n for n in load_folder(out)[0]}
        self.assertEqual(nodes["root"], Node("root", {}, "", ""))
        self.assertEqual(nodes["a"], Node("a", {"title": "A"}, "", ""))
        self.assertEqual(nodes["b"], Node("b", {}, "", "n"))

    def test_import_stores_what_a_reload_would_see(self):
        node = node_json("a", details="d1\r\nd2\rd3", notes="n1\r\nn2")
        node["fields"].update({"summary": "line1\nline2\r\nline3", "padded": "  x  "})
        data = good_data(nodes=[node_json("root", parent=""), node])
        loaded = {n.id: n for n in load_folder(import_file(self.html(data), self.target))[0]}["a"]
        self.assertEqual((loaded.details, loaded.notes), ("d1\nd2\nd3", "n1\nn2"))
        self.assertEqual((loaded.fields["summary"], loaded.fields["padded"]), ("line1 line2 line3", "x"))

    def test_a_field_named_id_cannot_override_the_file_name(self):
        data = good_data()
        data["nodes"][1]["fields"]["id"] = "root"
        out = import_file(self.html(data), self.target)
        text = (out / "a.md").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"^id:.*$", text, re.MULTILINE), ["id: a"])

    def test_import_into_an_existing_folder_without_markdown_keeps_other_files(self):
        self.target.mkdir(parents=True)
        (self.target / "notes.txt").write_text("keep", encoding="utf-8")
        (self.target / ".ideamap-log").write_text("keep too", encoding="utf-8")
        import_file(self.html(good_data()), self.target)
        self.assertEqual(sorted(p.name for p in self.target.iterdir()),
                         [".ideamap-log", "a.md", "notes.txt", "root.md"])
        self.assertEqual((self.target / "notes.txt").read_text(encoding="utf-8"), "keep")

    def test_import_refuses_existing_folder_without_overwrite_and_overwrites_cleanly(self):
        self.target.mkdir(parents=True)
        write_node(self.target, "root", parent="", title="OLD ROOT")
        write_node(self.target, "stale", title="stale")
        (self.target / "broken.md").write_text("no frontmatter", encoding="utf-8")
        before = contents(self.target)
        path = self.html(good_data())
        with self.assertRaisesRegex(ShareError, "overwrite"):
            import_file(path, self.target)
        self.assertEqual(contents(self.target), before)
        self.assertEqual(import_file(path, self.target, overwrite=True), self.target)
        self.assertEqual(sorted(contents(self.target)), ["a.md", "root.md"])  # stale and broken are gone
        self.assertEqual(load_folder(self.target)[0][0].title, "a")
        self.assertNotIn("OLD ROOT", (self.target / "root.md").read_text(encoding="utf-8"))
        self.assertEqual([p for p in self.target.iterdir() if p.name.startswith(".")], [])

    def test_overwrite_removes_only_idea_files_and_keeps_other_files(self):
        self.target.mkdir(parents=True)
        write_node(self.target, "stale", title="stale")
        (self.target / "broken.md").write_text("no frontmatter", encoding="utf-8")
        for name in ("Readme.md", "notes.txt", ".ideamap-log", ".ideamap-server", "My Notes.md"):
            (self.target / name).write_text("KEEP " + name, encoding="utf-8")
        (self.target / "sub").mkdir()
        (self.target / "sub" / "deep.md").write_text("KEEP deep", encoding="utf-8")
        import_file(self.html(good_data()), self.target, overwrite=True)
        self.assertEqual(
            sorted(p.name for p in self.target.iterdir()),
            [".ideamap-log", ".ideamap-server", "My Notes.md", "Readme.md", "a.md", "notes.txt", "root.md", "sub"],
        )
        for name in ("Readme.md", "notes.txt", ".ideamap-log", ".ideamap-server", "My Notes.md"):
            self.assertEqual((self.target / name).read_text(encoding="utf-8"), "KEEP " + name)
        self.assertEqual((self.target / "sub" / "deep.md").read_text(encoding="utf-8"), "KEEP deep")

    def test_without_overwrite_any_markdown_file_blocks_the_import(self):
        self.target.mkdir(parents=True)
        (self.target / "Readme.md").write_text("mine", encoding="utf-8")
        with self.assertRaisesRegex(ShareError, "overwrite"):
            import_file(self.html(good_data()), self.target)
        self.assertEqual(listing(self.target), ["Readme.md"])

    def test_overwrite_refuses_to_replace_a_file_that_is_not_an_idea_file(self):
        data = good_data(nodes=[node_json("root", parent=""), node_json("readme")])
        for number, (name, make) in enumerate((
            ("README.md", lambda p: p.write_text("mine", encoding="utf-8")),
            ("Readme.md", lambda p: p.write_text("mine", encoding="utf-8")),
            ("readme.MD", lambda p: p.write_text("mine", encoding="utf-8")),
            ("readme.md", lambda p: p.mkdir()),
        )):
            with self.subTest(name):
                target = self.tmp / ("t%d" % number)  # not named after the file: the filesystem may ignore case
                target.mkdir()
                make(target / name)
                before = listing(target)
                with self.assertRaisesRegex(ShareError, re.escape(name)):
                    import_file(self.html(data), target, overwrite=True)
                self.assertEqual(listing(target), before)
                if (target / name).is_file():
                    self.assertEqual((target / name).read_text(encoding="utf-8"), "mine")

    def test_overwrite_never_replaces_a_kept_file_the_filesystem_folds_onto_a_new_name(self):
        self.target.mkdir(parents=True)
        kept = self.target / "\u017ftale.md"  # long s: APFS and NTFS fold it onto "stale.md", ext4 does not
        kept.write_text("MINE", encoding="utf-8")
        if not (self.target / "stale.md").exists():
            self.skipTest("this filesystem does not fold U+017F onto 's' (like ext4); the guard is pinned "
                          "for every platform by ClashGuardTests")
        data = good_data(nodes=[node_json("root", parent=""), node_json("stale")])
        before = listing(self.target)
        with self.assertRaisesRegex(ShareError, "\u017ftale\\.md"):
            import_file(self.html(data), self.target, overwrite=True)
        self.assertEqual(listing(self.target), before)
        self.assertEqual(kept.read_bytes(), b"MINE")

    def test_install_never_replaces_a_file_that_is_not_being_replaced(self):
        # defense in depth: even if the up-front check missed a name (a race, an odd filesystem),
        # the swap itself refuses to write onto an existing file and puts everything back
        self.target.mkdir(parents=True)
        write_node(self.target, "root", parent="", title="OLD ROOT")
        before = contents(self.target)
        with mock.patch.object(share, "_files_to_replace", lambda *args: []):
            with self.assertRaisesRegex(ShareError, "nothing was changed"):
                import_file(self.html(good_data()), self.target, overwrite=True)
        self.assertEqual(contents(self.target), before)
        self.assertEqual([p.name for p in self.target.iterdir()], ["root.md"])

    def test_overwrite_replaces_a_symlinked_idea_file_without_touching_its_target(self):
        self.target.mkdir(parents=True)
        precious = self.tmp / "precious.md"
        precious.write_text("PRECIOUS", encoding="utf-8")
        try:
            os.symlink(str(precious), str(self.target / "root.md"))
        except (OSError, NotImplementedError):
            self.skipTest("symlinks are not available")
        import_file(self.html(good_data()), self.target, overwrite=True)
        self.assertEqual(precious.read_text(encoding="utf-8"), "PRECIOUS")
        self.assertFalse((self.target / "root.md").is_symlink())
        self.assertIn("id: root", (self.target / "root.md").read_text(encoding="utf-8"))

    def test_import_target_must_be_a_folder(self):
        self.target.parent.mkdir(parents=True)
        self.target.write_text("a file", encoding="utf-8")
        with self.assertRaisesRegex(ShareError, "not a folder"):
            import_file(self.html(good_data()), self.target)
        self.assertEqual(self.target.read_text(encoding="utf-8"), "a file")

    def test_import_rejects_null_missing_and_bad_format(self):
        no_block = self.tmp / "none.html"
        no_block.write_text("<html><body>just a page</body></html>", encoding="utf-8")
        before = listing(self.tmp)
        with self.assertRaisesRegex(ShareError, "no ideamap data"):
            import_file(no_block, self.target)
        for label, text, pattern in (
            ("null", "null", "no brainstorm"),
            ("empty", "  ", "not valid JSON"),
            ("invalid json", '{"format": 1,', "not valid JSON"),
            ("a list", "[]", "JSON object"),
            ("a string", '"x"', "JSON object"),
            ("format 2", json.dumps(good_data(format=2)), "format"),
            ("format true", json.dumps(good_data(format=True)), "format"),
            ("format 1.0", json.dumps(good_data(format=1.0)), "format"),
            ("format string", json.dumps(good_data(format="1")), "format"),
            ("format missing", json.dumps({"slug": "x", "nodes": good_data()["nodes"]}), "format"),
            ("nodes missing", json.dumps({"format": 1, "slug": "x"}), "nodes"),
            ("nodes not a list", json.dumps(good_data(nodes={"root": {}})), "nodes"),
            ("no nodes", json.dumps(good_data(nodes=[])), "root"),
            ("NaN", '{"format": NaN, "slug": "x", "nodes": []}', "format"),
        ):
            with self.subTest(label):
                self.assert_refused(text, pattern)
        self.assertEqual(listing(self.tmp), sorted(before + ["in.html"]))

    def test_import_rejects_a_block_that_never_ends_or_is_deeply_nested(self):
        unterminated = self.tmp / "open.html"
        unterminated.write_text('<script type="application/json" id="ideamap-data">{"format": 1', encoding="utf-8")
        with self.assertRaisesRegex(ShareError, "ideamap data"):
            import_file(unterminated, self.target)
        self.assert_refused("[" * 100000, "not valid JSON")
        self.assert_refused('{"format": 1, "slug": "x", "nodes": [], "n": %s}' % ("9" * 5000), "not valid JSON")

    def test_import_rejects_traversal_slug_and_ids(self):
        for slug in ("../x", "..", ".", "/etc/passwd", "a/b", "x\n", "UPPER", "Mixed", "", " x", "x y", "a\\b", 5, None,
                     ["x"], "é"):
            with self.subTest(slug=slug):
                self.assert_refused(good_data(slug=slug), "slug")
        for bad_id in ("../evil", "../../evil", "/abs", "a/b", "root\n", "Root", "", "x.md", "a b", "evil\x00", 7, None,
                       ["a"], {"a": 1}, "é", "\uff52\uff4f\uff4f\uff54"):  # the last is a fullwidth "root"
            with self.subTest(id=bad_id):
                nodes = [node_json("root", parent=""), dict(node_json("a"), id=bad_id)]
                self.assert_refused(good_data(nodes=nodes), "id")
        self.assertFalse((self.tmp / "evil.md").exists())

    def test_import_rejects_a_missing_slug_and_never_uses_it_for_an_explicit_target(self):
        data = good_data()
        del data["slug"]
        self.assert_refused(data, "slug")
        self.assert_refused(good_data(slug="../escape"), "slug")
        self.assertEqual(listing(self.tmp), ["in.html"])

    def test_import_rejects_field_names_that_would_corrupt_the_frontmatter(self):
        for key in ("x\nid: root", "x\r\nid: root", "a:b", "", " ", " lead", "trail ", "a\nb", ":"):
            with self.subTest(key=key):
                node = node_json("a")
                node["fields"][key] = "v"
                self.assert_refused(good_data(nodes=[node_json("root", parent=""), node]), "field name")

    def test_import_rejects_values_that_are_not_text(self):
        for value in (5, None, True, ["x"], {"a": "b"}, 1.5):
            with self.subTest(value=value):
                node = node_json("a")
                node["fields"]["title"] = value
                self.assert_refused(good_data(nodes=[node_json("root", parent=""), node]), "must be text")
        for key in ("details", "notes"):
            for value in (5, None, ["x"], {"a": 1}, False):
                with self.subTest(key=key, value=value):
                    node = node_json("a", **{key: value})
                    self.assert_refused(good_data(nodes=[node_json("root", parent=""), node]), key)
        for fields in ("title", ["title"], 5, None):
            with self.subTest(fields=fields):
                node = node_json("a", fields=fields)
                self.assert_refused(good_data(nodes=[node_json("root", parent=""), node]), "fields")

    def test_import_rejects_text_that_cannot_be_written_as_utf8(self):
        for where in ("details", "notes", "title", "key"):
            with self.subTest(where):
                node = node_json("a")
                if where == "key":
                    node["fields"]["bad\ud800key"] = "v"
                elif where == "title":
                    node["fields"]["title"] = "bad \ud800"
                else:
                    node[where] = "bad \udfff"
                self.assert_refused(good_data(nodes=[node_json("root", parent=""), node]), "UTF-8")

    def test_import_rejects_a_details_with_a_notes_heading_line(self):
        for details in ("intro\n## Notes\nspilled", "## Notes", "a\r\n## Notes\r\nb", "a\r## Notes\rb",
                        "a\r\n## Notes\rb", "a\r## Notes\r\nb", "\r## Notes", "x\n\n## Notes"):
            with self.subTest(details=details):
                node = node_json("a", details=details)
                self.assert_refused(good_data(nodes=[node_json("root", parent=""), node]), "Notes")

    def test_import_allows_notes_heading_text_that_is_not_the_heading_line(self):
        details = "mention ## Notes inline\n### Notes\n## Notes extra\n---"
        notes = "line\n## Notes\nstill my notes"
        node = node_json("a", details=details, notes=notes)
        out = import_file(self.html(good_data(nodes=[node_json("root", parent=""), node])), self.target)
        loaded = {n.id: n for n in load_folder(out)[0]}["a"]
        self.assertEqual((loaded.details, loaded.notes), (details, notes))

    def test_import_rejects_duplicate_ids_a_missing_root_and_odd_nodes(self):
        root = node_json("root", parent="")
        self.assert_refused(good_data(nodes=[root, node_json("a"), node_json("a")]), "duplicate")
        self.assert_refused(good_data(nodes=[root, dict(root)]), "duplicate")
        self.assert_refused(good_data(nodes=[node_json("a"), node_json("b")]), "root")
        self.assert_refused(good_data(nodes=[root, "a"]), "object")
        self.assert_refused(good_data(nodes=[root, None]), "object")
        self.assert_refused(good_data(nodes=[root, ["a"]]), "object")

    def test_import_applies_size_caps(self):
        many = good_data(nodes=[node_json("root", parent="")] + [node_json("n%d" % i) for i in range(6)])
        with mock.patch.object(share, "MAX_NODES", 5):
            self.assert_refused(many, "more than 5 ideas")
        big = good_data()
        big["nodes"][1]["details"] = "x" * 500
        with mock.patch.object(share, "MAX_DATA_BYTES", 300):
            self.assert_refused(big, "too large")
        path = self.html(good_data())
        with mock.patch.object(share, "MAX_FILE_BYTES", 100):
            with self.assertRaisesRegex(ShareError, "too large"):
                import_file(path, self.target)
        self.assertFalse(self.target.parent.exists())

    def test_import_unreadable_or_non_utf8_files(self):
        with self.assertRaisesRegex(ShareError, "cannot read"):
            import_file(self.tmp / "missing.html", self.target)
        with self.assertRaisesRegex(ShareError, "cannot read"):
            import_file(self.tmp, self.target)
        bad = self.tmp / "bad.html"
        bad.write_bytes(b'<script type="application/json" id="ideamap-data">\xff\xfe</script>')
        with self.assertRaisesRegex(ShareError, "UTF-8"):
            import_file(bad, self.target)

    def test_a_failed_write_leaves_no_new_folder_and_no_temp_files(self):
        real = share._write_text
        calls = []

        def flaky(path, text):
            calls.append(path)
            if len(calls) == 2:
                raise OSError("disk full")
            return real(path, text)

        path = self.html(good_data())
        before = listing(self.tmp)
        with mock.patch.object(share, "_write_text", flaky):
            with self.assertRaisesRegex(ShareError, "nothing was changed"):
                import_file(path, self.target)
        self.assertEqual(len(calls), 2)
        self.assertEqual(listing(self.tmp), before)  # the new folder, its parents and the stage dir are gone again

    def test_a_failed_swap_restores_the_previous_folder(self):
        self.target.mkdir(parents=True)
        write_node(self.target, "root", parent="", title="OLD ROOT")
        write_node(self.target, "stale", title="stale")
        (self.target / "Readme.md").write_text("mine", encoding="utf-8")
        before = contents(self.target)
        path = self.html(good_data(nodes=[node_json("root", parent=""), node_json("a"), node_json("b")]))
        real_replace = os.replace
        for failing_call in range(1, 6):
            with self.subTest(failing_call=failing_call):
                calls = []

                def flaky(src, dst):
                    calls.append(dst)
                    if len(calls) == failing_call:
                        raise PermissionError("denied")
                    return real_replace(src, dst)

                with mock.patch.object(share.os, "replace", flaky):
                    with self.assertRaisesRegex(ShareError, "nothing was changed"):
                        import_file(path, self.target, overwrite=True)
                self.assertEqual(contents(self.target), before)
                self.assertEqual(sorted(p.name for p in self.target.iterdir()), sorted(before))

    def test_whatever_import_accepts_reads_back_as_the_same_nodes(self):
        rng = random.Random(20261125)
        pieces = ["a", "B", " ", "\n", "\r", "\r\n", ":", "---", "## Notes", "## Notes ", "#", "id: root", "\t", "é", "日",
                  "<", "</script>", "\\", "'", '"', "\x00", "\x0b", "\u2028", "\x85", "-", "x: y"]

        def text(max_parts: int) -> str:
            return "".join(rng.choice(pieces) for _ in range(rng.randint(0, max_parts)))

        accepted = rejected = 0
        for i in range(400):
            fields = {text(3): text(4) for _ in range(rng.randint(0, 3))}
            node = {"id": "n", "fields": fields, "details": text(8), "notes": text(8)}
            data = good_data(nodes=[node_json("root", parent=""), node])
            target = self.tmp / ("fuzz-%d" % i)
            try:
                import_file(self.html(data), target)
            except ShareError:
                rejected += 1
                self.assertFalse(target.exists())
                continue
            accepted += 1
            nodes, warnings = load_folder(target)
            self.assertEqual((warnings, [n.id for n in nodes]), ([], ["n", "root"]), repr(node))
            expected_fields = {k: clean_value(v) for k, v in fields.items() if k != "id"}
            loaded = nodes[0]
            self.assertEqual(loaded.fields, expected_fields, repr(node))
            self.assertEqual(loaded.details, normalize_newlines(node["details"]).strip("\n"), repr(node))
            self.assertEqual(loaded.notes, normalize_newlines(node["notes"]).strip("\n"), repr(node))
            self.assertEqual(sorted(p.name for p in target.iterdir()), ["n.md", "root.md"])
        self.assertGreater(accepted, 20)
        self.assertGreater(rejected, 20)


def page_json(body: object = "<p>new</p>", **changes: object) -> dict:
    return dict({"written": "2026-12-16T10:00:00", "top": "", "body": body, "bottom": ""}, **changes)


class ImportPagesTests(ImportCase):
    def data(self, pages: object) -> dict:
        return dict(good_data(nodes=[node_json("root", parent=""), node_json("a"), node_json("b")]), pages=pages)

    def page_names(self) -> List[str]:
        return sorted(p.name for p in (self.target / "pages").iterdir())

    def test_a_write_up_is_cleaned_before_it_is_written(self):
        import_file(self.html(self.data({"a": page_json("<p>x</p><script>bad()</script><div>")})), self.target)
        self.assertEqual((self.target / "pages" / "a.html").read_text(encoding="utf-8"), STAMP + "<p>x</p><div></div>")

    def test_anything_odd_is_refused_before_anything_is_written(self):
        cases = [
            ([], "pages must be an object"), ({"a": "x"}, "a: the page must be an object"),
            ({"nope": page_json()}, "no such idea: 'nope'"), ({"../x": page_json()}, "no such idea"),
            ({"a": page_json(5)}, "a: body must be text"), ({"a": page_json(written=None)}, "a: written must be text"),
            ({"a": page_json(written="soon --><script>")}, "a: written must be a time"),
            ({"a": page_json(written="2026-99-16T10:00:00")}, "a: written must be a time"),
            ({"a": page_json("x" * (share.pages.MAX_PAGE + 1))}, "a: the page is over 512 KiB"),
            ({"a": page_json("\ud800")}, "cannot be stored as UTF-8"),
        ]
        for pages, pattern in cases:
            with self.subTest(pattern=pattern):
                self.assert_refused(self.data(pages), pattern)

    def test_overwrite_replaces_the_pages_it_brings_and_keeps_the_others(self):
        self.target.mkdir(parents=True)
        write_node(self.target, "root", parent="")
        (self.target / "pages").mkdir()
        for name in ("a.html", "b.html", "mine.txt"):
            (self.target / "pages" / name).write_text("old", encoding="utf-8")
        path = self.html(self.data({"a": page_json()}))
        with self.assertRaises(ShareError):
            import_file(path, self.target)
        import_file(path, self.target, overwrite=True)
        self.assertEqual(self.page_names(), ["a.html", "b.html", "mine.txt"])
        self.assertEqual((self.target / "pages" / "a.html").read_text(encoding="utf-8"), STAMP + "<p>new</p>")
        self.assertEqual((self.target / "pages" / "b.html").read_text(encoding="utf-8"), "old")

    def test_an_old_page_is_not_replaced_without_overwrite(self):
        (self.target / "pages").mkdir(parents=True)  # no ideas in the folder, but a page
        (self.target / "pages" / "a.html").write_text("old", encoding="utf-8")
        self.assert_refused(self.data({"a": page_json()}), "pages/a.html")

    def test_a_pages_folder_that_is_a_link_is_never_written_through(self):
        self.target.mkdir(parents=True)
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "a.html").write_text("theirs", encoding="utf-8")
        symlink_or_skip(outside, self.target / "pages")
        path = self.html(self.data({"a": page_json()}))
        for overwrite in (False, True):
            with self.assertRaisesRegex(ShareError, "pages is not a real folder"):
                import_file(path, self.target, overwrite=overwrite)
        self.assertEqual((outside / "a.html").read_text(encoding="utf-8"), "theirs")
        self.assertEqual([p.name for p in self.target.iterdir()], ["pages"])

    def test_a_failed_import_puts_everything_back(self):
        self.target.mkdir(parents=True)
        write_node(self.target, "root", parent="", title="OLD")
        path = self.html(self.data({"a": page_json(), "b": page_json()}))
        real_replace = os.replace
        for old_page in (False, True):
            if old_page:
                (self.target / "pages").mkdir()
                (self.target / "pages" / "a.html").write_text("old", encoding="utf-8")
            before = listing(self.target)
            for failing_call in range(1, 7 + old_page):
                with self.subTest(failing_call=failing_call, old_page=old_page):
                    calls = []

                    def flaky(src, dst):
                        calls.append(dst)
                        if len(calls) == failing_call:
                            raise PermissionError("denied")
                        return real_replace(src, dst)

                    with mock.patch.object(share.os, "replace", flaky):
                        with self.assertRaisesRegex(ShareError, "nothing was changed"):
                            import_file(path, self.target, overwrite=True)
                    self.assertEqual(listing(self.target), before)
                    if old_page:
                        self.assertEqual((self.target / "pages" / "a.html").read_text(encoding="utf-8"), "old")


class ClashGuardTests(unittest.TestCase):
    """`_clashing_files` decides with answers from the filesystem, which these tests inject."""

    @staticmethod
    def clashes(names, stale, new, existing, same=()):
        """`existing`: names the filesystem says are taken; `same`: pairs it says are one entry."""
        pairs = {frozenset(pair) for pair in same}
        return share._clashing_files(
            names, stale, set(new), lambda n: n in existing, lambda a, b: frozenset((a, b)) in pairs)

    def test_a_name_the_filesystem_folds_onto_a_new_file_is_a_clash_and_is_named(self):
        self.assertEqual(
            self.clashes(["root.md", "\u017ftale.md"], ["root.md"], ["root.md", "stale.md"],
                         existing={"root.md", "stale.md"}, same=[("\u017ftale.md", "stale.md")]),
            ["\u017ftale.md"])

    def test_the_new_name_itself_is_named_when_the_occupant_cannot_be_found(self):
        self.assertEqual(self.clashes(["x.md"], [], ["stale.md"], existing={"stale.md"}), ["stale.md"])

    def test_a_filesystem_that_keeps_the_names_apart_sees_no_clash(self):
        self.assertEqual(self.clashes(["\u017ftale.md", "notes.txt"], [], ["root.md", "stale.md"], existing=set()), [])

    def test_stale_files_are_replaced_on_purpose_so_they_are_not_clashes(self):
        names = ["root.md", "stale.md", "Readme.md", "notes.txt"]
        self.assertEqual(
            self.clashes(names, ["root.md", "stale.md"], ["root.md", "stale.md", "a.md"],
                         existing={"root.md", "stale.md"}),
            [])

    def test_names_that_differ_only_in_ascii_case_are_refused_even_where_the_filesystem_keeps_them_apart(self):
        self.assertEqual(self.clashes(["README.md", "readme.MD"], [], ["readme.md"], existing=set()),
                         ["README.md", "readme.MD"])

    def test_a_kept_readme_does_not_get_in_the_way_of_unrelated_ideas(self):
        self.assertEqual(
            self.clashes(["Readme.md", "notes.txt", "a.md"], ["a.md"], ["root.md", "a.md"], existing={"a.md"}), [])


class CliTests(ExportCase):
    def test_export_prints_the_output_path(self):
        code, out, err = run_main(["export", self.folder, "-o", self.tmp / "x.html"])
        self.assertEqual((code, out, err), (0, "%s\n" % (self.tmp / "x.html"), ""))
        self.assertTrue((self.tmp / "x.html").is_file())

    def test_export_default_output_is_slug_html_in_the_cwd(self):
        code, out, err = run_main(["export", self.folder])
        self.assertEqual((code, out, err), (0, "demo.html\n", ""))
        self.assertTrue((self.tmp / "demo.html").is_file())

    def test_export_refuses_an_existing_output_and_overwrite_allows_it(self):
        (self.tmp / "x.html").write_text("mine", encoding="utf-8")
        code, out, err = run_main(["export", self.folder, "-o", self.tmp / "x.html"])
        self.assertEqual((code, out), (2, ""))
        self.assertTrue(err.startswith("error: "))
        self.assertIn("--overwrite", err)
        self.assertEqual((self.tmp / "x.html").read_text(encoding="utf-8"), "mine")
        code, out, err = run_main(["export", self.folder, "-o", self.tmp / "x.html", "--overwrite"])
        self.assertEqual((code, err), (0, ""))
        self.assertIn('id="ideamap-data"', (self.tmp / "x.html").read_text(encoding="utf-8"))

    def test_export_errors_exit_2(self):
        code, out, err = run_main(["export", self.tmp / "nope"])
        self.assertEqual((code, out, err), (2, "", "error: not a folder: %s\n" % (self.tmp / "nope")))

    def test_export_prints_warnings_for_skipped_files_and_still_exports(self):
        write_node(self.folder, "Bad_Name", parent="q1")
        code, out, err = run_main(["export", self.folder])
        self.assertEqual((code, out), (0, "demo.html\n"))
        self.assertTrue(err.startswith("warning: Bad_Name.md"), err)
        self.assertEqual(err.count("\n"), 1)
        self.assertTrue((self.tmp / "demo.html").is_file())

    def test_import_prints_the_folder_and_overwrite_flag_works(self):
        run_main(["export", self.folder, "-o", self.tmp / "x.html"])
        code, out, err = run_main(["import", self.tmp / "x.html", self.tmp / "copy"])
        self.assertEqual((code, out, err), (0, "%s\n" % (self.tmp / "copy"), ""))
        self.assertEqual(sorted(p.name for p in (self.tmp / "copy").iterdir()), ["o1.md", "o2.md", "q1.md", "root.md"])
        code, out, err = run_main(["import", self.tmp / "x.html", self.tmp / "copy"])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("--overwrite", err)
        code, out, err = run_main(["import", self.tmp / "x.html", self.tmp / "copy", "--overwrite"])
        self.assertEqual((code, out, err), (0, "%s\n" % (self.tmp / "copy"), ""))

    def test_import_default_folder_is_brainstorms_slug(self):
        run_main(["export", self.folder, "-o", self.tmp / "x.html"])
        code, out, err = run_main(["import", self.tmp / "x.html"])
        self.assertEqual((code, out, err), (0, "brainstorms/demo\n", ""))
        self.assertTrue((self.tmp / "brainstorms" / "demo" / "root.md").is_file())

    def test_import_errors_exit_2(self):
        (self.tmp / "bad.html").write_text("<html></html>", encoding="utf-8")
        code, out, err = run_main(["import", self.tmp / "bad.html"])
        self.assertEqual((code, out), (2, ""))
        self.assertTrue(err.startswith("error: "), err)
        self.assertFalse((self.tmp / "brainstorms").exists())
        code, out, err = run_main(["import", self.tmp / "missing.html"])
        self.assertEqual((code, out), (2, ""))
        self.assertIn("cannot read", err)


if __name__ == "__main__":
    unittest.main()
