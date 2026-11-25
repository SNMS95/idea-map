import unittest

from ideamap_lib.nodes import KINDS, ROOT_ID, STATUSES, build_tree, load_folder, parse_node, serialize_node
from tests.helpers import EXAMPLE


class ExampleBrainstormTests(unittest.TestCase):
    def test_example_is_a_clean_22_node_tree(self):
        nodes, warnings = load_folder(EXAMPLE)
        self.assertEqual(len(nodes), 22)
        self.assertEqual(warnings, [])
        self.assertEqual(build_tree(nodes).orphans, set())
        self.assertEqual(sum(1 for n in nodes if n.status == "chosen"), 6)

    def test_example_fields_are_valid(self):
        nodes, _ = load_folder(EXAMPLE)
        for node in nodes:
            with self.subTest(node=node.id):
                self.assertIn(node.kind, KINDS)
                self.assertIn(node.status, STATUSES)
                self.assertTrue(node.title)
                self.assertTrue(node.details)
                self.assertEqual(node.parent == "", node.id == ROOT_ID)
        root = next(n for n in nodes if n.id == ROOT_ID)
        self.assertEqual(root.kind, "topic")

    def test_example_files_are_canonical(self):
        paths = sorted(EXAMPLE.glob("*.md"))
        self.assertEqual(len(paths), 22)
        for path in paths:
            with self.subTest(file=path.name):
                text = path.read_text(encoding="utf-8")
                self.assertEqual(serialize_node(parse_node(path.stem, text)), text)

    def test_example_only_populate_live_has_a_note(self):
        nodes, _ = load_folder(EXAMPLE)
        self.assertEqual({n.id: n.notes for n in nodes if n.notes}, {"populate-live": "Example note."})


if __name__ == "__main__":
    unittest.main()
