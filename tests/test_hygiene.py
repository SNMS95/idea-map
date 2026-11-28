"""No raw invisible characters in the test and app sources.

Test data that needs a bidi control, a zero-width character, a BOM or the like writes it as an escape
(``\\u202e`` in Python and JS, ``\\u202e`` in JSON), so that what a reader sees is what the code holds.
"""
import tempfile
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


# files under tests/ that are not text and are not scanned (any other file must decode as UTF-8, or the scan fails)
BINARY_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".ico", ".pdf", ".zip", ".gz", ".woff", ".woff2", ".ttf", ".otf",
                   ".pyc", ".so", ".dylib")
APP = Path("skills") / "ideamap" / "app"


def scanned_files(root: Path = REPO):
    """Every file under `root`/tests/ but dotfiles (a Finder-made .DS_Store), caches and known binary types, and the
    app's own .js, .py and .html files (not the vendored d3)."""
    tests_dir = root / "tests"
    tests = [p for p in tests_dir.rglob("*") if p.is_file() and "__pycache__" not in p.parts
             and p.suffix.lower() not in BINARY_SUFFIXES
             and not any(part.startswith(".") for part in p.relative_to(tests_dir).parts)]
    app_dir = root / APP
    app = [p for p in app_dir.rglob("*") if p.is_file() and p.suffix in (".js", ".py", ".html")
           and "vendor" not in p.relative_to(app_dir).parts and "__pycache__" not in p.parts]
    return sorted(tests + app)


def problems(root: Path = REPO):
    """`<path>:<line> U+XXXX ...` for each line with raw invisible characters, and `<path>: not UTF-8 text` for a
    scanned file that does not decode (a new kind of file is scanned, or fails: it is never skipped unread)."""
    found = []
    for path in scanned_files(root):
        name = path.relative_to(root)
        try:
            text = path.read_bytes().decode("utf-8")
        except UnicodeDecodeError:
            found.append("%s: not UTF-8 text" % name)
            continue
        for number, line in enumerate(text.split("\n"), 1):
            codes = ["U+%04X" % ord(c) for c in line if invisible(c)]
            if codes:
                found.append("%s:%d %s" % (name, number, " ".join(codes)))
    return found


class InvisibleCharacterTests(unittest.TestCase):
    def test_the_check_knows_the_characters_it_is_for(self):
        for code in (0x202E, 0x2066, 0x200B, 0x200D, 0xFEFF, 0x00AD, 0x2028, 0x2029, 0x00A0, 0x3000, 0x0085, 0x0000,
                     0x001B, 0x007F, 0xFE0F, 0xE0041, 0xE0100, 0x3164, 0x034F, 0x0600):
            self.assertTrue(invisible(chr(code)), hex(code))
        for char in "a \t\n\r\u00e9\u65e5\u0445\uff20\u2026\u201c\U0001F600":
            self.assertFalse(invisible(char), hex(ord(char)))

    def fake_repo(self) -> Path:
        """A temporary tree shaped like the repository (probes never go into the real tests/ folder)."""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / "tests" / "js").mkdir(parents=True)
        (root / APP / "vendor").mkdir(parents=True)
        (root / "tests" / "test_clean.py").write_text("x = 1\n", encoding="utf-8")
        (root / APP / "ui.js").write_text("var x = 1;\n", encoding="utf-8")
        return root

    def test_raw_invisible_characters_are_found_in_a_test_file_and_in_the_app(self):
        for char in ("\u200b", "\u202e", "\ufeff", "\u0085"):
            with self.subTest(code=hex(ord(char))):
                root = self.fake_repo()
                (root / "tests" / "test_planted.py").write_text("x = 'a%sb'\n" % char, encoding="utf-8")
                (root / APP / "ui.js").write_text("var x = 1;\nvar y = 'a%sb';\n" % char, encoding="utf-8")
                code = "U+%04X" % ord(char)
                self.assertEqual(problems(root), ["%s:2 %s" % (APP / "ui.js", code),
                                                  "%s:1 %s" % (Path("tests") / "test_planted.py", code)])

    def test_dotfiles_known_binaries_caches_and_vendor_are_skipped(self):
        root = self.fake_repo()
        binary = b"\x00\x00\x00\x01Bud1\x87\xff\xfe"
        (root / "tests" / ".DS_Store").write_bytes(binary)
        (root / "tests" / "js" / ".DS_Store").write_bytes(binary)
        (root / "tests" / "shot.png").write_bytes(binary)
        (root / "tests" / "font.WOFF2").write_bytes(binary)
        (root / "tests" / "__pycache__").mkdir()
        (root / "tests" / "__pycache__" / "x.cpython-312.pyc").write_bytes(binary)
        (root / APP / "vendor" / "d3.min.js").write_text("var z = 'a\u200bb';\n", encoding="utf-8")
        self.assertEqual(problems(root), [])
        self.assertEqual(scanned_files(root), [root / APP / "ui.js", root / "tests" / "test_clean.py"])

    def test_a_new_kind_of_file_is_scanned_and_an_undecodable_one_fails(self):
        root = self.fake_repo()
        (root / "tests" / "cases.yaml").write_text("a: 'x\u2066y'\n", encoding="utf-8")
        (root / "tests" / "blob.dat").write_bytes(b"\x00\x87\xff\xfe")
        self.assertEqual(problems(root), ["tests/blob.dat: not UTF-8 text", "tests/cases.yaml:1 U+2066"])

    def test_no_raw_invisible_characters_in_tests_and_app_sources(self):
        self.assertGreater(len(scanned_files()), 20)
        self.assertEqual(problems(), [], "write these as escapes; a file that is not text needs a known binary suffix")


if __name__ == "__main__":
    unittest.main()
