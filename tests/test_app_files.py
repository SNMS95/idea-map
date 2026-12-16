"""The browser app's files: colour tokens for every stage in both themes, and what v4 took out stays out.

The ids are read from model.js (`STAGES`), so a new stage cannot ship without a light and a
dark colour in index.html.
"""
import re
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parent.parent / "skills" / "ideamap" / "app"
INDEX_HTML = APP / "index.html"
MODEL_JS = APP / "model.js"
PARTS = ("bg", "border", "text")


def table_ids(source: str, name: str):
    """The `id: "..."` values of model.js's `var <name> = freeze([...]);` table, in order."""
    match = re.search(r"var %s = freeze\(\[(.*?)\]\);" % name, source, re.DOTALL)
    if not match:
        raise AssertionError("model.js no longer defines %s the way this test reads it" % name)
    return re.findall(r'\bid: "([a-z-]+)"', match.group(1))


def block_after(text: str, opener: str) -> str:
    """The text of the `{...}` block that starts at the first `opener` (which ends with "{")."""
    start = text.index(opener) + len(opener)
    depth = 1
    for at in range(start, len(text)):
        if text[at] == "{":
            depth += 1
        elif text[at] == "}":
            depth -= 1
            if depth == 0:
                return text[start:at]
    raise AssertionError("unbalanced block after " + opener)


def tokens(block: str):
    return set(re.findall(r"(--[a-z0-9-]+)\s*:", block))


class ColourTokenTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        source = MODEL_JS.read_text(encoding="utf-8")
        cls.stages = table_ids(source, "STAGES")
        html = INDEX_HTML.read_text(encoding="utf-8")
        style = html[html.index("<style>"):html.index("</style>")]
        cls.light = tokens(block_after(style, ":root {"))
        dark_media = block_after(style, "@media (prefers-color-scheme: dark) {")
        cls.dark = tokens(block_after(dark_media, ":root {"))
        cls.style = style

    def test_the_tables_are_read(self):
        self.assertEqual(self.stages, ["topic", "not-started", "in-progress", "needs-decision", "decided", "chosen",
                                       "rejected", "parked"])
        self.assertEqual(self.style.count("@media (prefers-color-scheme: dark)"), 1)

    def test_every_stage_has_its_colours_in_both_themes(self):
        for stage in self.stages:
            for part in PARTS:
                name = "--stage-%s-%s" % (stage, part)
                with self.subTest(token=name):
                    self.assertIn(name, self.light, "light theme")
                    self.assertIn(name, self.dark, "dark theme")

    def test_every_stage_has_a_colour_rule(self):
        for stage in self.stages:
            with self.subTest(stage=stage):
                self.assertIn('[data-stage="%s"]' % stage, self.style)

    def test_no_stage_token_is_only_in_one_theme(self):
        ours = re.compile(r"^--stage-")
        self.assertEqual({t for t in self.light if ours.match(t)}, {t for t in self.dark if ours.match(t)})


class RemovedInV4Tests(unittest.TestCase):
    """The review aids, confidence, the section boxes, Preview and the zoom buttons are gone, with their styling."""

    def test_no_trace_is_left_in_the_app(self):
        html = INDEX_HTML.read_text(encoding="utf-8")
        ui = (APP / "ui.js").read_text(encoding="utf-8")
        for word in ("confidence", "reviewed", "review-", "incomplete", "marked.min", "window.marked", "preview", "color-by", "colorBy", "--conf-",
                     "zoomSel", "NOTES_SCALE", "section-box", "history-list"):
            with self.subTest(word=word):
                self.assertNotIn(word, html)
                self.assertNotIn(word, ui)

    def test_every_id_and_class_in_the_stylesheet_is_used(self):
        """A rule for something ui.js no longer draws is left-over styling."""
        html = INDEX_HTML.read_text(encoding="utf-8")
        style = re.sub(r"/\*.*?\*/", "", html[html.index("<style>"):html.index("</style>")], flags=re.DOTALL)
        body = html[html.index("</style>"):] + (APP / "ui.js").read_text(encoding="utf-8")
        names = set()
        for selector in re.findall(r"([^{}]+)\{", style):
            names.update(re.findall(r"[.#]([a-z][a-z0-9-]*)", selector))
        self.assertGreater(len(names), 40)
        unused = sorted(n for n in names if not re.search(r"(?<![\w-])%s(?![\w-])" % re.escape(n), body))
        self.assertEqual(unused, [])


class MapBackgroundTests(unittest.TestCase):
    """Safari sends wheel events to an SVG only where SVG content is under the pointer (WebKit bugs 226683 and
    309779): over empty map space the wheel did nothing. A background shape fills the whole map, so the wheel
    zooms everywhere. It sits outside the panned viewport, is painted in the page colour and counts as empty
    space for a click that clears the selection."""

    @classmethod
    def setUpClass(cls):
        cls.ui = (APP / "ui.js").read_text(encoding="utf-8")
        cls.style = INDEX_HTML.read_text(encoding="utf-8")

    def test_the_map_has_a_full_size_background_before_the_viewport(self):
        bg = re.search(r'dom\.bg = dom\.svg\.append\("rect"\)\.attr\("class", "map-bg"\)'
                       r'\.attr\("width", "100%"\)\.attr\("height", "100%"\)', self.ui)
        self.assertIsNotNone(bg, "ui.js no longer builds the map's background the way this test reads it")
        self.assertLess(bg.start(), self.ui.index('dom.viewport = dom.svg.append("g")'))

    def test_the_background_is_painted_in_the_page_colour(self):
        self.assertIn("#map .map-bg { fill: var(--bg); }", self.style)

    def test_a_click_on_the_background_clears_the_selection(self):
        self.assertIn("(event.target === dom.svg.node() || event.target === dom.bg.node()) && !overPeek(event)",
                      self.ui)


if __name__ == "__main__":
    unittest.main()
