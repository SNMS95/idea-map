"""No raw invisible characters in the test and app sources.

Test data that needs a bidi control, a zero-width character, a BOM or the like writes it as an escape
(``\\u202e`` in Python and JS, ``\\u202e`` in JSON), so that what a reader sees is what the code holds.
"""
import unicodedata
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
# blank-looking characters that are not in one of the categories below
INVISIBLE_EXTRA = {0x034F, 0x115F, 0x1160, 0x180B, 0x180C, 0x180D, 0x180F, 0x3164, 0xFFA0}


def invisible(char: str) -> bool:
    """A character that shows as nothing (or as a plain space) but is not one: C0/DEL/C1 controls other than tab,
    line feed and carriage return; format characters (Cf: bidi controls, zero-width characters, the BOM, soft
    hyphen, tag characters); the line and paragraph separators; spaces other than U+0020 (NBSP, ideographic space
    and the like); variation selectors; and a few other blank letters (Hangul fillers, the combining grapheme joiner)."""
    if char in "\t\n\r":
        return False
    code = ord(char)
    category = unicodedata.category(char)
    return (
        category in ("Cc", "Cf", "Zl", "Zp")
        or (category == "Zs" and char != " ")
        or 0xFE00 <= code <= 0xFE0F
        or 0xE0100 <= code <= 0xE01EF
        or code in INVISIBLE_EXTRA
    )


TEXT_SUFFIXES = (".py", ".js", ".json", ".html", ".md", ".txt")


def scanned_files():
    """The text files under tests/ (by suffix; no dotfiles such as a Finder-made .DS_Store, no caches) and the app's
    own .js, .py and .html files (not the vendored d3)."""
    tests_dir = REPO / "tests"
    tests = [p for p in tests_dir.rglob("*") if p.is_file() and p.suffix in TEXT_SUFFIXES
             and "__pycache__" not in p.parts and not any(part.startswith(".") for part in p.relative_to(tests_dir).parts)]
    app_dir = REPO / "skills" / "ideamap" / "app"
    app = [p for p in app_dir.rglob("*") if p.is_file() and p.suffix in (".js", ".py", ".html")
           and "vendor" not in p.relative_to(app_dir).parts and "__pycache__" not in p.parts]
    return sorted(tests + app)


class InvisibleCharacterTests(unittest.TestCase):
    def test_the_check_knows_the_characters_it_is_for(self):
        for code in (0x202E, 0x2066, 0x200B, 0x200D, 0xFEFF, 0x00AD, 0x2028, 0x2029, 0x00A0, 0x3000, 0x0085, 0x0000,
                     0x001B, 0x007F, 0xFE0F, 0xE0041, 0xE0100, 0x3164, 0x034F, 0x0600):
            self.assertTrue(invisible(chr(code)), hex(code))
        for char in "a \t\n\r\u00e9\u65e5\u0445\uff20\u2026\u201c\U0001F600":
            self.assertFalse(invisible(char), hex(ord(char)))

    def test_a_binary_file_under_tests_is_skipped_not_an_error(self):
        # a Finder-made tests/.DS_Store (or any other non-text file) must not make the scan fail on its bytes
        probes = [REPO / "tests" / ".hygiene-probe-dotfile", REPO / "tests" / "hygiene-probe.bin"]
        for probe in probes:
            self.assertFalse(probe.exists(), probe)
        try:
            for probe in probes:
                probe.write_bytes(b"\x00\x00\x00\x01Bud1\x87\xff\xfe")
            files = scanned_files()
            for probe in probes:
                self.assertNotIn(probe, files)
            self.assertIn(REPO / "tests" / "test_hygiene.py", files)
            self.assertIn(REPO / "tests" / "js" / "model.test.js", files)
            self.assertTrue(any(p.suffix == ".json" for p in files))  # the fixtures are still scanned
            for path in files:
                path.read_bytes().decode("utf-8")  # every scanned file is text
        finally:
            for probe in probes:
                if probe.exists():
                    probe.unlink()

    def test_no_raw_invisible_characters_in_tests_and_app_sources(self):
        files = scanned_files()
        self.assertGreater(len(files), 20)
        found = []
        for path in files:
            text = path.read_bytes().decode("utf-8")
            for number, line in enumerate(text.split("\n"), 1):
                codes = ["U+%04X" % ord(c) for c in line if invisible(c)]
                if codes:
                    found.append("%s:%d %s" % (path.relative_to(REPO), number, " ".join(codes)))
        self.assertEqual(found, [], "write these as escapes")


if __name__ == "__main__":
    unittest.main()
