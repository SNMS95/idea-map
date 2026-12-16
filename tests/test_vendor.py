import hashlib
import re
import tempfile
import unittest
from pathlib import Path

from ideamap_lib.share import export_folder
from tests.helpers import EXAMPLE

VENDOR = Path(__file__).resolve().parent.parent / "skills" / "ideamap" / "app" / "vendor"
ISC_TEXT = "Permission to use, copy, modify, and/or distribute this software for any purpose"


class VendorLicenseTests(unittest.TestCase):
    def read(self, name):
        return (VENDOR / name).read_text(encoding="utf-8")

    def test_d3_license_text_is_shipped(self):
        text = self.read("LICENSE-d3.txt")
        self.assertIn("Copyright 2010-2023 Mike Bostock", text)
        self.assertIn(ISC_TEXT, text)
        self.assertIn('THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES', text)

    def test_d3_is_the_only_vendored_library(self):
        self.assertEqual(sorted(p.name for p in VENDOR.iterdir()), ["LICENSE-d3.txt", "VERSIONS.md", "d3.min.js"])
        self.assertNotIn("marked", self.read("VERSIONS.md"))

    def test_versions_file_points_at_the_license_files(self):
        versions = self.read("VERSIONS.md")
        self.assertIn("LICENSE-d3.txt", versions)

    def test_vendored_scripts_still_match_the_recorded_hashes(self):
        versions = self.read("VERSIONS.md")
        for name in ("d3.min.js",):
            with self.subTest(file=name):
                row = next(line for line in versions.splitlines() if line.startswith("| `%s`" % name))
                recorded = re.search(r"`([0-9a-f]{64})`", row).group(1)
                self.assertEqual(hashlib.sha256((VENDOR / name).read_bytes()).hexdigest(), recorded)

    def test_export_inlines_the_scripts_but_not_the_license_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            page = export_folder(EXAMPLE, Path(tmp) / "out.html").read_text(encoding="utf-8")
        self.assertIn("https://d3js.org v7.9.0", page)  # the script is inlined as before
        self.assertNotIn(ISC_TEXT, page)
        self.assertNotIn("LICENSE-", page)


if __name__ == "__main__":
    unittest.main()
