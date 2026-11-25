import tempfile
import unittest
from pathlib import Path

from tests.helpers import EXAMPLE, make_basic, run_main, write_node


class OutlineTests(unittest.TestCase):
    def test_outline_prints_tree(self):
        code, out, err = run_main(["outline", EXAMPLE])
        self.assertEqual(code, 0)
        self.assertEqual(err, "")
        lines = out.splitlines()
        self.assertEqual(lines[0], "root [open] ideamap: a live idea map for Claude brainstorms")
        self.assertTrue(any(l.startswith("    populate-live [chosen] Claude adds them live") for l in lines))

    def test_outline_missing_folder_exit_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            code, out, err = run_main(["outline", Path(tmp) / "nope"])
        self.assertEqual(code, 2)
        self.assertEqual(out, "")
        self.assertIn("error:", err)

    def test_outline_folder_without_root_exit_2(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = make_basic(Path(tmp))
            (folder / "root.md").unlink()
            code, out, err = run_main(["outline", folder])
        self.assertEqual(code, 2)
        self.assertEqual(out, "")
        self.assertIn("no root.md", err)

    def test_outline_warns_about_skipped_files_and_still_prints(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = make_basic(Path(tmp))
            write_node(folder, "Bad_Name", parent="q1")
            code, out, err = run_main(["outline", folder])
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("root [open] root\n"))
        self.assertIn("warning: Bad_Name.md", err)


if __name__ == "__main__":
    unittest.main()
