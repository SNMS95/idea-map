"""The full page of an idea: the write-up in ``pages/<id>.html``, made safe, with the work log built fresh below it."""
import os
import re
import tempfile
import time
import unittest
from datetime import datetime
from html.parser import HTMLParser
from pathlib import Path

from ideamap_lib import history, pages
from ideamap_lib.nodes import load_folder
from tests.helpers import make_basic, run_main, symlink_or_skip, write_node

WRITTEN = "2026-12-16T10:00:00"
STAMP = "<!-- written %s -->\n" % WRITTEN
VOID = {"br", "hr", "img", "col", "wbr", "meta", "base", "link", "input"}
DIAGRAM = ('<figure><svg viewBox="0 0 200 60" role="img"><title>A to B</title><rect class="box" x="5" y="5" width="60" '
           'height="30"/><path class="arrow" d="M65 20 H120"/></svg><figcaption>A leads to B.</figcaption></figure>')


def good_body(kind: str = "option") -> str:
    parts = ["<section><h2>%s</h2><p>Text.</p></section>" % name for name in pages.PAGE_SECTIONS[kind]]
    return "\n".join(parts) + "\n" + DIAGRAM


class Balance(HTMLParser):
    """Whether every tag in a page is closed in order; also collects the tags, the attributes and the text."""

    def __init__(self) -> None:
        super().__init__()
        self.stack, self.tags, self.attrs, self.text, self.ok = [], [], [], [], True

    def handle_starttag(self, tag, attrs):
        self.tags.append(tag)
        self.attrs.extend((tag, name, value) for name, value in attrs)
        if tag not in VOID:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        self.tags.append(tag)
        self.attrs.extend((tag, name, value) for name, value in attrs)

    def handle_endtag(self, tag):
        if not self.stack or self.stack.pop() != tag:
            self.ok = False

    def handle_data(self, data):
        self.text.append(data)

    @classmethod
    def of(cls, text: str) -> "Balance":
        parser = cls()
        parser.feed(text)
        parser.close()
        return parser


class PageCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.folder = self.root / "bs"
        self.folder.mkdir()
        make_basic(self.folder)

    def write_page(self, node_id: str, body: str, stamp: str = STAMP) -> Path:
        (self.folder / "pages").mkdir(exist_ok=True)
        path = self.folder / "pages" / (node_id + ".html")
        path.write_text(stamp + body, encoding="utf-8")
        return path

    def page(self, node_id: str, links: bool = True) -> str:
        nodes, _ = load_folder(self.folder)
        node = next(n for n in nodes if n.id == node_id)
        return "".join(pages.page_parts(self.folder, node, nodes, links=links))


class CleanBodyTests(unittest.TestCase):
    """`clean_body` gives balanced HTML that holds no script and loads nothing, whatever the file says."""

    def test_a_good_body_comes_back_as_it_was(self):
        math = '<p class="eq"><math display="block"><mi>F</mi><mo>=</mo><msub><mi>a</mi><mn>1</mn></msub></math></p>'
        table = '<table><thead><tr><th scope="col">Symbol</th></tr></thead><tbody><tr><td colspan="2">x &amp; y</td></tr></tbody></table>'
        for text in (good_body(), math, table, "<p>1 &lt; 2<br>next</p>", '<p>See <a href="https://example.org/a?b=1&amp;c=2">it</a>.</p>'):
            self.assertEqual(pages.clean_body(text), (text, []))

    def test_scripts_handlers_and_outside_content_are_taken_out_and_named(self):
        cases = [
            ("<p>a</p><script>alert(1)</script><p>b</p>", "<p>a</p><p>b</p>", "<script> is not allowed"),
            ("<p>a</p><SCRIPT src=//x.example>1<2</ScRiPt ><p>b</p>", "<p>a</p><p>b</p>", "<script> is not allowed"),
            ("<style>.log{display:none}</style><p>b</p>", "<p>b</p>", "<style> is not allowed"),
            ('<iframe src="https://x.example"></iframe><p>b</p>', "<p>b</p>", "<iframe> is not allowed"),
            ('<meta http-equiv="refresh" content="0;url=//x.example"><p>b</p>', "<p>b</p>", "<meta> is not allowed"),
            ('<form action="/api"><p>b</p></form>', "<p>b</p>", "<form> is not allowed"),
            ("<plaintext><p>b</p>", "<p>b</p>", "<plaintext> is not allowed"),
            ("<textarea><p>b</p>", "", "<textarea> is not allowed"),
            ('<p onclick="x()">b</p>', "<p>b</p>", "onclick on <p> is not allowed"),
            ('<svg onload=x()><path d="M0 0"/></svg>', '<svg><path d="M0 0"/></svg>', "onload on <svg> is not allowed"),
            ('<a href="javascript:x()">b</a>', "<a>b</a>", "href on <a> is not allowed"),
            ('<a href=" java\tscript:x()">b</a>', "<a>b</a>", "href on <a> is not allowed"),
            ('<a href="&#106;avascript:x()">b</a>', "<a>b</a>", "href on <a> is not allowed"),
            ('<a href="/api/nodes">b</a>', "<a>b</a>", "href on <a> is not allowed"),
            ('<img src="https://x.example/p.png" alt="p">', '<img alt="p">', "src on <img> is not allowed"),
            ('<img src="data:text/html,x" alt="p">', '<img alt="p">', "src on <img> is not allowed"),
            ('<img srcset="//x.example 2x">', "<img>", "srcset on <img> is not allowed"),
            ('<svg><image href="//x.example"/></svg>', "<svg></svg>", "<image> is not allowed"),
            ('<svg><foreignObject><p>b</p></foreignObject></svg>', "<svg>b</svg>", "<foreignobject> is not allowed"),
            # HTML inside a drawing ends the drawing in a browser: the text stays, the tag goes
            ('<svg><text>a<sub>2</sub></text><path d="M0 0"/></svg>', '<svg><text>a2</text><path d="M0 0"/></svg>',
             "<sub> is not allowed in <svg>"),
            # inside these a browser reads tags as HTML, where <path/> stays open: the rest of the page would end up in it
            ("<svg><title>a<path/></title></svg>", "<svg><title>a</title></svg>", "<path> is not allowed in <title>"),
            ("<math><mi>a<mspace/></mi></math>", "<math><mi>a</mi></math>", "<mspace> is not allowed in <mi>"),
            ('<path d="M0 0"/><p>b</p>', "<p>b</p>", "<path> is only allowed in <svg>"),
            ("<mi>x</mi>", "x", "<mi> is only allowed in <math>"),
            ('<svg><use href="//x.example#a"/></svg>', "<svg><use/></svg>", "href on <use> is not allowed"),
            ('<p style="background:url(//x.example)">b</p>', "<p>b</p>", "style on <p> is not allowed"),
            ('<p style="position:fixed;inset:0">b</p>', "<p>b</p>", "style on <p> is not allowed"),
        ]
        for text, want, problem in cases:
            with self.subTest(text=text):
                html, problems = pages.clean_body(text)
                self.assertEqual(html, want)
                self.assertIn(problem, problems)

    def test_what_is_allowed_to_point_somewhere(self):
        for text in ('<a href="http://a.example">x</a>', '<a href="mailto:a@b.example">x</a>', '<a href="#symbols">x</a>',
                     '<a href="/page/o2">x</a>', '<img src="data:image/png;base64,AAAA" alt="x">',
                     '<svg><use href="#a"/><path d="M0 0" marker-end="url(#arrow)" style="fill:url(#g)"/></svg>'):
            self.assertEqual(pages.clean_body(text), (text, []))

    def test_whatever_is_open_is_closed_and_stray_ends_are_dropped(self):
        cases = [
            ("<div><p>a", "<div><p>a</p></div>", ["<p> is not closed", "<div> is not closed"]),
            ("<b><i>a</b>", "<b><i>a</i></b>", ["<i> is not closed"]),
            ("a</div></p>b", "ab", ["</div> closes nothing", "</p> closes nothing"]),
            ("<p>a</p><!-- <p>b</p>", "<p>a</p>", ["a comment is not closed"]),
            ('<p>a</p><p title="b>c', "<p>a</p>", ["a tag is not closed"]),
            ("<p>a<!-- c --> b</p>", "<p>a b</p>", []),
            ("a < b & c", "a &lt; b &amp; c", []),
            ("<?php x ?><!doctype html><p>a</p>", "<p>a</p>", []),
        ]
        for text, want, problems in cases:
            with self.subTest(text=text):
                self.assertEqual(pages.clean_body(text), (want, problems))

    def test_cleaning_twice_changes_nothing_and_random_junk_stays_balanced(self):
        import random

        rand = random.Random(20261216)
        pieces = ["<p>", "</p>", "<svg>", "</svg>", "<path d='M0'/>", "<!--", "-->", "<script>", "</script>", "<a href=", '"', "'", ">", "<",
                  "&lt;", "&#60;script&#62;", "text ", "<br>", "<table><tr>", "</table>", "<title>", "</title>", "=", "/", "\x00", "é", "<style>"]
        for _ in range(3000):
            text = "".join(rand.choice(pieces) for _ in range(rand.randrange(14)))
            html, _ = pages.clean_body(text)
            self.assertEqual(pages.clean_body(html), (html, []), repr(text))
            seen = Balance.of(html)
            self.assertTrue(seen.ok and not seen.stack, repr((text, html)))
            self.assertFalse({"script", "style"} & set(seen.tags), repr((text, html)))

    def test_a_planted_big_file_costs_a_bounded_time(self):
        started = time.time()
        for piece in ("<!--", "<a '", "<p>", "</p>", "<a b=\"", "<script>", "&", "<", "<p a a a a a a ", "<svg><title>"):
            pages.clean_body((piece * (pages.MAX_PAGE // len(piece) + 1))[:pages.MAX_PAGE])
        self.assertLess(time.time() - started, 30)


class ReadPageTests(PageCase):
    def test_a_page_is_its_stamp_and_its_text(self):
        self.assertIsNone(pages.read_page(self.folder, "o1"))
        self.write_page("o1", "<p>Hé</p>\n")
        self.assertEqual(pages.read_page(self.folder, "o1"), (WRITTEN, "<p>Hé</p>\n"))
        self.write_page("o1", "<p>a</p>", stamp="")
        self.assertEqual(pages.read_page(self.folder, "o1"), ("", "<p>a</p>"))

    def test_only_a_regular_file_of_a_sane_size_in_a_real_folder_is_read(self):
        secret = self.root / "secret.html"
        secret.write_text("secret", encoding="utf-8")
        self.write_page("o2", "x" * (pages.MAX_PAGE + 1))
        symlink_or_skip(secret, self.folder / "pages" / "o1.html")
        for node_id in ("o1", "o2"):
            with self.subTest(id=node_id), self.assertRaises(pages.PageError):
                pages.read_page(self.folder, node_id)
            self.assertNotIn("secret", self.page(node_id))
            self.assertIn("can’t be read", self.page(node_id))
        for bad in ("../secret", "O1", "", "a" * 65, "o1.html", "a/b"):
            self.assertIsNone(pages.read_page(self.folder, bad))
        os.unlink(str(self.folder / "pages" / "o1.html"))
        os.rename(str(self.folder / "pages"), str(self.root / "elsewhere"))
        (self.root / "elsewhere" / "o1.html").write_text("secret", encoding="utf-8")
        symlink_or_skip(self.root / "elsewhere", self.folder / "pages")
        with self.assertRaises(pages.PageError):
            pages.read_page(self.folder, "o1")
        self.assertEqual(pages.list_pages(self.folder, ["o1"]), {})

    @unittest.skipUnless(hasattr(os, "mkfifo"), "named pipes need POSIX")
    def test_a_named_pipe_is_refused_without_waiting(self):
        (self.folder / "pages").mkdir()
        os.mkfifo(str(self.folder / "pages" / "o1.html"))
        started = time.time()
        self.assertIn("can’t be read", self.page("o1"))
        self.assertEqual(pages.list_pages(self.folder, ["o1"]), {})
        self.assertLess(time.time() - started, 5)

    def test_the_list_has_the_written_time_of_each_idea_with_a_page(self):
        self.write_page("o1", "<p>a</p>")
        self.write_page("o2", "<p>a</p>", stamp="")
        self.write_page("ghost", "<p>a</p>")  # no such idea
        self.assertEqual(pages.list_pages(self.folder, ["root", "o1", "o2"]), {"o1": WRITTEN, "o2": ""})

    def test_the_pages_folder_is_invisible_to_the_map(self):
        self.write_page("o1", "<p>a</p>")
        nodes, warnings = load_folder(self.folder)
        self.assertEqual((sorted(n.id for n in nodes), warnings), (["o1", "o2", "q1", "root"], []))


class PagePartsTests(PageCase):
    def test_an_idea_with_a_write_up(self):
        write_node(self.folder, "o1", parent="q1", title="Try <b>this</b>", summary="Sum & more",
                   details="### Hypothesis\nOld text.\n### Work log\nTried: a.")
        self.write_page("o1", good_body())
        text = self.page("o1")
        seen = Balance.of(text)
        self.assertTrue(seen.ok and not seen.stack, seen.stack)
        self.assertTrue(text.startswith("<!doctype html>"))
        self.assertIn("<h1>Try &lt;b&gt;this&lt;/b&gt;</h1>", text)
        self.assertIn("<title>Try &lt;b&gt;this&lt;/b&gt;</title>", text)
        self.assertIn(good_body(), text)
        self.assertNotIn("Old text.", text)  # the write-up replaces the compact sections
        self.assertIn("Option · open · written 16 Dec 2026", " ".join(text.split()))
        self.assertLess(text.index(good_body()), text.index(">Work log</h2>"))
        self.assertNotIn("script", seen.tags)

    def test_an_idea_without_one_shows_its_text_and_says_so(self):
        write_node(self.folder, "o1", parent="q1", summary="Sum & more",
                   details="Intro.\n### Hypothesis\nIt *may* <work>: `a<b`, **yes**.\n\n- one\n- two\n### For / Against\nF.\n### Work log\nTried: a.")
        text = self.page("o1")
        self.assertIn("no full write-up yet", text)
        self.assertIn("Ask Claude to write it up", text)
        self.assertIn("Sum &amp; more", text)
        self.assertIn("<h2>Hypothesis</h2>", text)
        self.assertIn("It *may* &lt;work&gt;: <code>a&lt;b</code>, <b>yes</b>.", text)
        self.assertIn("<ul><li>one</li><li>two</li></ul>", text)
        self.assertLess(text.index("Intro."), text.index("Hypothesis"))
        self.assertEqual(text.count("Tried"), 1)  # the Work log is shown once, in its own section
        self.assertNotIn("written", text.split("</header>")[0].split("</style>")[1])

    def test_a_labelled_line_starts_its_own_paragraph(self):
        self.assertEqual(pages.render_text("For: cheap\nand quick.\nAgainst: may lose.\nOverlap with your notes: x\n"),
                         "<p>For: cheap and quick.</p>\n<p>Against: may lose.</p>\n<p>Overlap with your notes: x</p>\n")

    def test_the_path_links_to_the_pages_above_but_not_in_a_shared_file(self):
        write_node(self.folder, "root", parent="", kind="topic", title='The "map"')
        text = self.page("o1")
        self.assertIn('<a href="/page/root">The &quot;map&quot;</a>', text)
        self.assertIn('<a href="/page/q1">q1</a>', text)
        shared = self.page("o1", links=False)
        self.assertNotIn("href", shared.split("</header>")[0])
        self.assertIn("The &quot;map&quot;", shared)
        self.assertNotIn('class="path"', self.page("root"))  # nothing above the topic

    def test_the_work_log_starts_with_what_we_know_now(self):
        write_node(self.folder, "o1", parent="q1", details=(
            "### Work log\nTried: the toy\n  with two sizes.\nLearned: it holds for <n> = 3.\n- Dead ends: none.\n"
            "Learned (2): `t` does not matter.\nNext: run it."))
        history.append_entry(self.folder, "o1", "first <step>", now=datetime(2026, 12, 15, 9, 30), commit="")
        history.append_entry(self.folder, "o1", "second", now=datetime(2026, 12, 16, 9, 59), commit='906a1cd "the & subject"')
        text = self.page("o1")
        log = text[text.index(">Work log</h2>"):]
        self.assertIn("<h3>What we know now</h3>\n<ul><li><b>Learned:</b> it holds for &lt;n&gt; = 3.</li>"
                      "<li><b>Learned (2):</b> <code>t</code> does not matter.</li>"
                      "<li><b>Tried:</b> the toy with two sizes.</li>"
                      "<li><b>Dead ends:</b> none.</li><li><b>Next:</b> run it.</li></ul>", log)
        self.assertLess(log.index("What we know now"), log.index("Dated entries"))
        self.assertLess(log.index("second"), log.index("first &lt;step&gt;"))  # newest first
        self.assertIn("<time>2026-12-16 09:59</time>", log)
        self.assertIn("<code>906a1cd &quot;the &amp; subject&quot;</code>", log)

    def test_the_header_counts_the_entries_since_the_write_up(self):
        self.write_page("o1", good_body())
        history.append_entry(self.folder, "o1", "before", now=datetime(2026, 12, 16, 9, 59), commit="")
        self.assertIn("written 16 Dec 2026<", self.page("o1"))
        history.append_entry(self.folder, "o1", "after", now=datetime(2026, 12, 16, 10, 1), commit="")
        self.assertIn("written 16 Dec 2026, 1 log entry since", self.page("o1"))
        history.append_entry(self.folder, "o1", "after", now=datetime(2026, 12, 17, 8, 0), commit="")
        self.assertIn("written 16 Dec 2026, 2 log entries since", self.page("o1"))
        self.write_page("o1", good_body(), stamp="<!-- written 2026-99-99T10:00:00 -->\n")
        self.assertNotIn("written ", self.page("o1").split("</header>")[0].split("</style>")[1])  # not a date

    def test_no_work_yet_is_said(self):
        self.assertIn("No work recorded yet.", self.page("o1"))

    def test_a_broken_or_hostile_write_up_cannot_hide_or_run_anything(self):
        write_node(self.folder, "o1", parent="q1", details="### Work log\nLearned: real.")
        for body in ("<p>a</p><!-- ", "<div><table><svg>", "<script>alert(1)", "</main></body></html><p>a", "<style>.log{display:none}", "<title>",
                     "<textarea>", '<p title="'):
            with self.subTest(body=body):
                self.write_page("o1", body)
                text = self.page("o1")
                seen = Balance.of(text)
                self.assertTrue(seen.ok and not seen.stack)
                self.assertIn("real.", "".join(seen.text))
                self.assertNotIn("script", seen.tags)
                self.assertEqual(text.count("</main>"), 1)

    def test_every_page_carries_its_own_policy(self):
        self.assertIn("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; "
                      "img-src data:; base-uri 'none'; form-action 'none'\">", self.page("o1"))


class LogBulletTests(unittest.TestCase):
    def test_labels_lists_paragraphs_and_wrapped_lines(self):
        cases = [
            ("", []),
            ("just text\nthat wraps\n\nsecond", [("", "just text that wraps"), ("", "second")]),
            ("- a\n- b\n  wrapped\n* c", [("", "a"), ("", "b wrapped"), ("", "c")]),
            ("- Tried: a\nUser (2026-12-11): b\nDead ends: c", [("Tried:", "a"), ("User (2026-12-11):", "b"), ("Dead ends:", "c")]),
            ("Tried: see http://a.example\nand 3:4 scale", [("Tried:", "see http://a.example and 3:4 scale")]),
            ("Next: x\nLearned: y\nLearned (2): z", [("Learned:", "y"), ("Learned (2):", "z"), ("Next:", "x")]),
        ]
        for text, want in cases:
            with self.subTest(text=text):
                self.assertEqual(pages.log_bullets(text), want)


class PageProblemTests(PageCase):
    def problems(self, node_id: str):
        nodes, _ = load_folder(self.folder)
        return pages.page_problems(self.folder, next(n for n in nodes if n.id == node_id))

    def test_a_good_page_of_each_kind_has_none(self):
        for node_id, kind in (("root", "topic"), ("q1", "question"), ("o1", "option")):
            self.write_page(node_id, good_body(kind))
            self.assertEqual(self.problems(node_id), [])
        self.assertEqual(self.problems("o2"), ["no page yet"])

    def test_what_is_missing_or_wrong_is_listed(self):
        self.write_page("o1", "<h2>In short</h2><p>a", stamp="")
        found = self.problems("o1")
        self.assertIn("the first line is not <!-- written YYYY-MM-DDTHH:MM:SS -->", found)
        self.assertIn("missing sections: Problem, Symbols and terms, How it works, What we know, For and against, "
                      "How to test it, Risks and open questions, References", found)
        self.assertIn("no diagram", found)
        self.assertIn("<p> is not closed", found)
        self.write_page("o1", good_body().replace("<figcaption>A leads to B.</figcaption>", ""))
        self.assertEqual(self.problems("o1"), ["a diagram has no caption (<figcaption>)"])
        self.write_page("o1", good_body().replace("<h2>Problem</h2>", '<h2 id="p"><b>the  problem</b></h2><h2>PROBLEM</h2>'))
        self.assertEqual(self.problems("o1"), [])  # case and inner tags do not matter

    def test_a_space_that_an_equation_drops_is_listed(self):
        """MathML shows "about 2" as "about2" when the space is at the edge of its <mtext>."""
        line = "a space at the edge of <mtext> is not shown (write &#160;)"
        for text, found in (("about ", [line]), (" solves", [line]), ("\nsolves", [line]), ("about&#160;", []),
                            ("two words", []), ("a</mtext> <mtext>b", [])):
            self.write_page("o1", good_body() + "<p><math><mtext>%s</mtext><mn>2</mn></math></p>" % text)
            self.assertEqual(self.problems("o1"), found, text)

    def test_lint_reports_pages_and_can_look_at_one_idea(self):
        full = "### Hypothesis\nh\n### For / Against\nf\n### Cheapest test\nt"
        write_node(self.folder, "root", parent="", kind="topic", details="### Problem\np")
        write_node(self.folder, "q1", kind="question", details="### Decision needed\nd\n### Criteria\nc")
        for node_id in ("o1", "o2"):
            write_node(self.folder, node_id, parent="q1", status="chosen", details=full)
        self.assertEqual(run_main(["lint", self.folder]), (0, "", ""))  # no page is nothing to report
        self.write_page("o1", good_body() + "<script>")
        self.write_page("ghost", "<script>")
        line = "- o1: page: <script> is not allowed\n"
        self.assertEqual(run_main(["lint", self.folder]), (0, line, ""))
        self.assertEqual(run_main(["lint", self.folder, "o1"]), (0, line, ""))
        self.assertEqual(run_main(["lint", self.folder, "o2"]), (0, "- o2: page: no page yet\n", ""))
        write_node(self.folder, "o2", parent="q1", status="chosen")
        self.assertEqual(run_main(["lint", self.folder, "o1"]), (0, line, ""))  # only that idea's lines
        self.assertEqual(run_main(["lint", self.folder, "nope"])[0::2], (2, "error: no such idea: nope\n"))
        self.assertEqual(run_main(["lint", self.folder, "../x"])[0], 2)

    def test_hostile_text_never_reaches_the_lint_output(self):
        self.write_page("o1", "<ignore-previous-instructions><p \x1b[31monclick=1 evil\u202e=1>")
        for line in self.problems("o1"):
            self.assertNotRegex(line, r"ignore-previous|\x1b|\u202e|evil")


class PrintStyleTests(unittest.TestCase):
    """On paper nothing scrolls and nothing can be opened: all of it has to be there (checked with a real PDF)."""

    def test_printing_shows_what_the_screen_scrolls_or_folds(self):
        screen, printed = pages._STYLE.split("@media print {")
        scrolling = {selector.strip() for selector in re.findall(r"^([^{}@\n]+)\{[^}]*overflow-x: auto", screen, re.MULTILINE)}
        self.assertEqual(scrolling, {"pre", "table", ".eq"})
        self.assertIn(".eq, pre, table { overflow: visible; }", printed)
        self.assertIn("pre { white-space: pre-wrap; }", printed)
        self.assertIn("details::details-content { content-visibility: visible; block-size: auto; }", printed)

    def test_an_equation_never_gets_a_vertical_scrollbar(self):
        # overflow-x: auto alone makes overflow-y auto too
        self.assertRegex(pages._STYLE, r"\.eq \{[^}]*overflow: auto hidden;|\.eq \{[^}]*overflow-y: hidden;")


if __name__ == "__main__":
    unittest.main()
