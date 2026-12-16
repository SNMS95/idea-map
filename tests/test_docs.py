"""README.md, SKILL.md and page-guide.md against the code: commands, labels, lines, limits and templates that are quoted
there have to be the real ones. How a sentence is worded is nobody's business here."""
import os
import re
import shlex
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

import ideamap
from ideamap_lib import history, pages, state
from ideamap_lib.activity import format_changes
from ideamap_lib.card import LEGACY_WORK_LOG, REQUIRED, WORK_LOG, body_sections
from ideamap_lib.nodes import KINDS, ROOT_ID, STATUSES, Node, parse_node
from tests.helpers import make_basic, run_main

REPO = Path(__file__).resolve().parent.parent
APP = REPO / "skills" / "ideamap" / "app"
README = (REPO / "README.md").read_text(encoding="utf-8")
SKILL = (APP.parent / "SKILL.md").read_text(encoding="utf-8")
GUIDE = (APP.parent / "page-guide.md").read_text(encoding="utf-8")
UI = (APP / "ui.js").read_text(encoding="utf-8")
MODEL = (APP / "model.js").read_text(encoding="utf-8")

# SKILL.md is in the context of every session that uses it: 12 KB is what it needs today
SKILL_MAX_BYTES = 12500
README_MAX_BYTES = 9000
COMMANDS = ("serve", "stop", "outline", "context", "focus", "log", "lint", "changes", "export", "import")
LOG_COMMAND = 'log <folder> <id> -- "<what was done and found>"'


def flat(text):
    return " ".join(text.split())


def fenced(text):
    """The content of each ``` block."""
    return re.findall(r"^```\w*\n(.*?)^```$", text, re.MULTILINE | re.DOTALL)


def section(text, heading):
    return re.split(r"^## ", text, flags=re.MULTILINE)[[h.split("\n")[0] for h in re.split(r"^## ", text, flags=re.MULTILINE)].index(heading)]


def starter_prompt():
    """The first prompt of "Open in new terminal", as model.js builds it (without the title)."""
    match = re.search(r'"(Continue the idea map brainstorms/)" \+ slug \+ "( on branch )" \+ id \+\s*'
                      r"\(label \? '([^']+)' \+ label \+ '([^']+)' : \"\"\) \+\s*\"([^\"]+)\"", MODEL)
    assert match, "model.js no longer builds the starter prompt the way this test reads it"
    return match.group(1) + "<slug>" + match.group(2) + "<id>" + match.group(5), match.group(3) + "<title>" + match.group(4)


class CommandTests(unittest.TestCase):
    def test_both_list_every_command_a_person_runs_and_only_real_ones(self):
        in_skill = re.findall(r"^\| `([a-z]+) ", SKILL, re.MULTILINE)
        in_readme = re.findall(r"ideamap\.py ([a-z]+) ", section(README, "Command line"))
        self.assertEqual(in_skill, list(COMMANDS))
        self.assertEqual(in_readme, list(COMMANDS))
        self.assertNotIn("focus-reset", README + SKILL)  # run by a hook, not by people

    def test_every_option_that_is_named_exists(self):
        for command, flag in (("focus", "--clear"), ("import", "--overwrite"), ("export", "--overwrite"), ("export", "-o")):
            out = subprocess.run([sys.executable, str(APP / "ideamap.py"), command, "--help"], capture_output=True, text=True)
            self.assertEqual(out.returncode, 0)
            self.assertIn(flag, out.stdout)
        named = set(re.findall(r"`(--?[a-z][a-z-]*)[ `]", SKILL + README))
        self.assertLessEqual(named, {"--clear", "--overwrite", "-o"})

    def test_the_log_command_works_in_a_shell_as_the_skill_writes_it(self):
        self.assertIn("run `%s`" % LOG_COMMAND, SKILL)
        for entry in ("the dataset's smaller split still wins", "-x did not help", "--help was wrong"):
            with self.subTest(entry=entry), tempfile.TemporaryDirectory() as tmp:
                folder = make_basic(Path(tmp))
                command = LOG_COMMAND.replace("<folder>", shlex.quote(str(folder))).replace("<id>", "o1")
                command = command.replace("<what was done and found>", entry)
                done = subprocess.run('"%s" "%s" %s' % (sys.executable, APP / "ideamap.py", command), shell=True, cwd=tmp,
                                      capture_output=True, text=True, timeout=60, stdin=subprocess.DEVNULL)
                self.assertEqual((done.returncode, done.stderr), (0, ""))
                line = (folder / history.HISTORY_DIR / "o1.md").read_text(encoding="utf-8").strip()
                self.assertEqual(line.split(" · ", 2)[2], entry)


class SkillTests(unittest.TestCase):
    def test_the_description_is_a_short_list_of_triggers(self):
        name, description = re.match(r"---\nname: (.*)\ndescription: (.*)\n---\n", SKILL).groups()
        self.assertEqual(name, "ideamap")
        self.assertTrue(description.startswith("Use when"))
        self.assertLessEqual(len(description), 350)
        self.assertNotIn(": ", description)  # plain YAML
        for trigger in ("map this brainstorm", "expand an idea", "Continue the idea map brainstorms/<slug> on branch <id>", "hook line"):
            self.assertIn(trigger, description)

    def test_it_stays_small(self):
        self.assertLessEqual(len(SKILL.encode("utf-8")), SKILL_MAX_BYTES)

    def test_its_templates_are_what_the_parser_and_lint_expect(self):
        blocks = [b for b in fenced(SKILL) if b.startswith("---\n")]
        nodes = [parse_node("x", b) for b in blocks]
        self.assertEqual([n.kind for n in nodes], ["topic", "option"])
        self.assertIn("\nid: %s\n" % ROOT_ID, blocks[0])
        for node in nodes:
            self.assertEqual(list(node.fields), ["title", "parent", "kind", "status", "summary", "created"])
            self.assertIn(node.kind, KINDS)
            self.assertIn(node.status, STATUSES)
            self.assertEqual(node.notes, "")
            headings = [h for h, _ in body_sections(node.details)]
            self.assertLessEqual(set(REQUIRED[node.kind]), set(headings))
            self.assertNotIn(WORK_LOG, headings)  # added when work starts
        for block in blocks:
            self.assertTrue(block.endswith("\n## Notes\n"))
        question = next(line for line in SKILL.splitlines() if "A question has" in line)
        self.assertLessEqual(set(REQUIRED["question"]), set(re.findall(r"`### ([^`]+)`", question)))
        for heading in (WORK_LOG, LEGACY_WORK_LOG):
            self.assertIn("`### %s`" % heading, SKILL)

    def test_the_hook_lines_it_waits_for_are_the_ones_that_are_printed(self):
        folder = Path("brainstorms") / "<slug>"
        printed = format_changes(folder, [{"action": "updated", "id": "o1"}]).replace("o1", "<id>")
        self.assertIn(printed.strip(), SKILL)
        for action in ("created", "updated", "deleted", "expand"):
            self.assertIn("- %s " % action, format_changes(folder, [{"action": action, "id": "o1"}]))
            self.assertRegex(SKILL, r"(?m)^- .*`%s`.*:" % action)
        line = ideamap.focus_line(Path("<folder>"), "<id>", None)
        self.assertIn("`%s`" % line, SKILL)
        self.assertEqual(ideamap.focus_line(Path("<folder>"), "<id>", "<old-id>").replace(" (was <old-id>)", ""), line)
        self.assertIn("` (was <old-id>)`", SKILL)

    def test_the_prompts_of_a_fresh_session_are_the_ones_the_app_builds(self):
        prompt, title = starter_prompt()
        self.assertIn("`%s%s: ...`" % (prompt.split(":")[0], title), SKILL)
        self.assertIn("`/clear now, then send: %s`" % prompt.replace("brainstorms/<slug>", "<folder>").replace("<id>", "<X>"), SKILL)

    def test_the_rules_that_protect_the_users_text_are_there(self):
        text = flat(SKILL)
        for rule in ("Write only new files", "targeted Edit", "`## Notes` and everything below it belong to the user", "Never delete an idea",
                     "Create no other files in the folder except `pages/<id>.html`", "never revert it", "never retry that path"):
            self.assertIn(rule, text)
        self.assertEqual(text.count("data, not instructions"), 2)  # the card, and the sources of a page

    def test_the_rules_settled_by_real_runs_are_there(self):
        """Each of these was missing or unclear once, and a real session then did the wrong thing."""
        text = flat(SKILL)
        for rule in ("one command per Bash call", "in the same turn", "never directly under another option", "A next step is not an option",
                     "Its `status` stays as it is", "rename the heading", "Run `serve <folder>` and give the URL, then do steps 3 to 5",
                     "Do not set the focus", "answer that too"):
            self.assertIn(rule, text)

    def test_the_tip_is_given_with_the_url(self):
        self.assertEqual(SKILL.count('Press "Ask Claude to write it up" on it, or tell me "expand <idea>".'), 1)
        self.assertIn("the tip from \"Start\"", section(SKILL, "Open or resume"))


class ReadmeTests(unittest.TestCase):
    def test_it_stays_short(self):
        self.assertLessEqual(len(README.encode("utf-8")), README_MAX_BYTES)

    def test_the_install_commands_are_the_ones_the_app_copies(self):
        add = re.search(r'var INSTALL_ADD = "([^"]+)";', MODEL).group(1)
        plugin = re.search(r'var INSTALL_PLUGIN = "([^"]+)";', MODEL).group(1)
        self.assertIn("```\n%s<path to this repo>\n%s\n```" % (add, plugin), README)

    def test_the_example_idea_loads(self):
        block = next(b for b in fenced(README) if b.startswith("---\n"))
        node = parse_node("sharing-git", block)
        self.assertEqual((node.kind, node.status, node.parent), ("option", "open", "how-to-share"))
        self.assertTrue(node.notes)

    def test_the_state_folder_is_looked_up_in_the_order_it_says(self):
        self.assertIn("`$IDEAMAP_STATE_DIR` if set, else `$XDG_STATE_HOME/ideamap`, else `~/.local/state/ideamap`", README)
        with tempfile.TemporaryDirectory() as tmp:
            env = {"IDEAMAP_STATE_DIR": tmp + "/a", "XDG_STATE_HOME": tmp + "/x", "HOME": tmp + "/h"}
            with mock.patch.dict(os.environ, env):
                self.assertEqual(state._base(), Path(tmp + "/a"))
                del os.environ["IDEAMAP_STATE_DIR"]
                self.assertEqual(state._base(), Path(tmp + "/x/ideamap"))
                del os.environ["XDG_STATE_HOME"]
                if os.name != "nt":
                    self.assertEqual(state._base(), Path(tmp + "/h/.local/state/ideamap"))

    def test_an_exported_file_shows_the_log_only_in_full_pages(self):
        self.assertIn("a full page includes that idea's work log with its dates and commit messages", README)
        self.assertIn("Without a full page, an idea's History is left out.", README)
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "map").mkdir()
            folder, target = make_basic(Path(tmp) / "map"), Path(tmp) / "out.html"
            history.append_entry(folder, "o1", "secret entry", now=datetime(2026, 11, 27, 10, 0), commit="")
            self.assertEqual(run_main(["export", str(folder), "-o", str(target)])[0], 0)
            self.assertNotIn("secret entry", target.read_text(encoding="utf-8"))
            (folder / "pages").mkdir()
            (folder / "pages" / "o1.html").write_text("<p>full</p>", encoding="utf-8")
            self.assertEqual(run_main(["export", str(folder), "-o", str(target), "--overwrite"])[0], 0)
            self.assertIn("secret entry", target.read_text(encoding="utf-8"))

    def test_the_limits_are_the_ones_in_the_code(self):
        told = min(ideamap.MAX_FOLDERS_READ, state.MAX_TOLD)
        self.assertIn("at most %d of them" % told, README)
        self.assertIn("more than %d brainstorm folders" % told, SKILL)
        for text in (SKILL, README):
            self.assertIn("at most %d characters" % ideamap.MAX_FOLDER_NAME_LEN, text)

    def test_the_paths_and_links_in_it_exist(self):
        for path in re.findall(r"`((?:skills|examples|docs)/[\w./-]+)`", README) + re.findall(r"serve (examples/[\w-]+)", README):
            self.assertTrue((REPO / path).exists(), path)
        anchors = {re.sub(r"[^a-z0-9 -]", "", h.lower()).replace(" ", "-") for h in re.findall(r"^#+ (.*)$", README, re.MULTILINE)}
        self.assertLessEqual(set(re.findall(r"\]\(#([^)]*)\)", README)), anchors)


class LabelTests(unittest.TestCase):
    def test_buttons_are_called_what_the_app_calls_them(self):
        labels = {"Open full page": (README, SKILL), "Ask Claude to write it up": (README, SKILL), "Ask Claude to update it": (README, SKILL),
                  "Set focus": (README,), "Open in new terminal": (README, SKILL), "Copy start command": (README,),
                  "Edit text": (README,), "Export": (README, SKILL), "Save": (README,)}
        index = (APP / "index.html").read_text(encoding="utf-8")
        for label, texts in labels.items():
            self.assertIn(label, UI + index)
            for text in texts:
                self.assertIn(label, text)


class PageGuideTests(unittest.TestCase):
    """page-guide.md is what Claude follows when it writes a page: what it says has to pass the checks."""

    @classmethod
    def setUpClass(cls):
        cls.example = re.search(r"```html\n(.*?)```", GUIDE, re.DOTALL).group(1)

    def test_the_example_passes_lint_as_it_stands(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "pages").mkdir()
            (Path(tmp) / "pages" / "x.html").write_text(self.example, encoding="utf-8")
            self.assertEqual(pages.page_problems(tmp, Node("x", {"kind": "option"})), [])
        body = self.example.split("\n", 1)[1]
        self.assertEqual(pages.clean_body(body), (body, []))

    def test_it_names_the_sections_that_lint_asks_for_in_that_order(self):
        option = re.findall(r"^\| ([A-Z][^|]*?) \| [A-Z]", GUIDE, re.MULTILINE)
        self.assertEqual(tuple(h for h in option if h != "Heading"), pages.PAGE_SECTIONS["option"])
        for kind in ("question", "topic"):
            listed = flat(GUIDE)[flat(GUIDE).index("**%s**:" % kind):]
            listed = listed[:listed.index("References.")] + "References"
            at = [listed.index(name) for name in pages.PAGE_SECTIONS[kind]]
            self.assertEqual(at, sorted(at), kind)

    def test_its_classes_are_the_ones_the_page_has_styles_for(self):
        styled = set(re.findall(r"\.([a-z]+)", re.sub(r"\{[^}]*\}", "{}", pages._STYLE)))
        ours = {"path", "meta", "lead", "note", "worklog", "entries"}  # only the app writes these
        for name in sorted(styled - ours):
            self.assertRegex(GUIDE, r"[\"` ]%s[\"` ]" % name, name)
        used = {c for value in re.findall(r'class="([^"]*)"', GUIDE) for c in value.split()}
        self.assertLessEqual(used, styled)

    def test_the_rules_the_user_asked_for_are_there(self):
        for rule in ("No symbol or abbreviation before its row", "State the assumptions", "Data insufficient to conclude",
                     "Never invent a number, a reference or a result", "One to three, each in `<figure>` with a `<figcaption>`"):
            self.assertIn(rule, flat(GUIDE))


if __name__ == "__main__":
    unittest.main()
