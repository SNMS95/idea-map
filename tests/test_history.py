import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import tracemalloc
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

import ideamap
from ideamap_lib import history
from ideamap_lib.nodes import load_folder
from tests.helpers import make_basic, run_main, symlink_or_skip

NOW = datetime(2026, 11, 28, 9, 5)
SEP = " · "
HOSTILE = "a\nb\x1b[31mred\u202eevil\x85nel\u2028ls" + SEP + "c\u200bd\r\n\tend"
HAS_GIT = shutil.which("git") is not None


def entry_line(date: str, commit: str, text: str) -> str:
    return "- %s%s%s%s%s" % (date, SEP, commit, SEP, text)


def finishes(test: unittest.TestCase, call, seconds: float = 5.0):
    """Run `call` in a thread and fail (instead of hanging) when it does not return within `seconds`."""
    result = {}

    def target():
        try:
            result["value"] = call()
        except BaseException as e:  # noqa: BLE001 - handed back to the test
            result["error"] = e

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(seconds)
    test.assertFalse(thread.is_alive(), "the call hung")
    if "error" in result:
        raise result["error"]
    return result.get("value")


def make_fifo_or_skip(path: Path) -> None:
    if not hasattr(os, "mkfifo"):
        raise unittest.SkipTest("this platform has no named pipes")
    os.mkfifo(str(path))


class HistoryCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.folder = self.root / "bs"
        self.folder.mkdir()
        make_basic(self.folder)
        self.hdir = self.folder / history.HISTORY_DIR
        self.file = self.hdir / "o1.md"


class AppendTests(HistoryCase):
    def test_constants(self):
        from ideamap_lib import state

        self.assertEqual((history.HISTORY_DIR, history.MAX_BYTES, history.MAX_ENTRY), ("history", 200 * 1024, 600))
        self.assertEqual(history.MAX_ID_LEN, state.MAX_ID_LEN)  # the server checks history ids with the latter

    def test_append_creates_the_folder_and_the_file_and_returns_the_line(self):
        line = history.append_entry(self.folder, "o1", "tried the AND vote", now=NOW, commit='abc1234 "subject"')
        self.assertEqual(line, entry_line("2026-11-28 09:05", 'abc1234 "subject"', "tried the AND vote"))
        self.assertTrue(self.hdir.is_dir() and not self.hdir.is_symlink())
        self.assertEqual(self.file.read_text(encoding="utf-8"), line + "\n")

    def test_entries_are_appended_and_an_empty_commit_is_no_commit(self):
        first = history.append_entry(self.folder, "o1", "one", now=NOW, commit="")
        second = history.append_entry(self.folder, "o1", "two", now=datetime(2026, 11, 29, 23, 59), commit="")
        self.assertEqual(first, entry_line("2026-11-28 09:05", "no commit", "one"))
        self.assertEqual(second, entry_line("2026-11-29 23:59", "no commit", "two"))
        self.assertEqual(self.file.read_text(encoding="utf-8"), first + "\n" + second + "\n")

    def test_commit_none_looks_it_up_with_git_commit(self):
        with mock.patch.object(history, "git_commit", return_value='def5678 "s"') as found:
            line = history.append_entry(self.folder, "o1", "x", now=NOW)
        found.assert_called_once_with(self.folder)
        self.assertIn(SEP + 'def5678 "s"' + SEP, line)
        with mock.patch.object(history, "git_commit", return_value=""):
            self.assertIn(SEP + "no commit" + SEP, history.append_entry(self.folder, "o1", "y", now=NOW))

    def test_now_defaults_to_the_current_local_minute(self):
        line = history.append_entry(self.folder, "o1", "x", commit="")
        stamp = line[2:18]
        self.assertLess(abs((datetime.strptime(stamp, "%Y-%m-%d %H:%M") - datetime.now()).total_seconds()), 120)

    def test_hostile_text_becomes_one_parseable_line_within_the_cap(self):
        for text in (HOSTILE, HOSTILE * 3000, "x" * (1 << 20), SEP * 500, "\n" * 1000 + "z"):
            with self.subTest(size=len(text)):
                if self.file.exists():
                    self.file.unlink()
                line = history.append_entry(self.folder, "o1", text, now=NOW, commit="c" + SEP + "d\n")
                raw = self.file.read_text(encoding="utf-8")
                self.assertEqual(raw, line + "\n")
                self.assertEqual(raw.count("\n"), 1)
                self.assertTrue(all(ch.isprintable() for ch in line), line)
                parts = line.split(SEP)
                self.assertEqual(len(parts), 3, line)
                self.assertLessEqual(len(parts[2]), history.MAX_ENTRY)
                entries, total = history.read_entries(self.folder, "o1")
                self.assertEqual(total, 1)
                self.assertEqual(entries[0]["text"], parts[2])
        line = history.append_entry(self.folder, "o1", HOSTILE, now=NOW, commit="")
        text = line.split(SEP)[2]
        for raw in ("\n", "\x1b", "\u202e", "\x85", "\u2028", "\u200b", "\r", "\t"):
            self.assertNotIn(raw, text)
        for escaped in ("\\n", "\\x1b", "\\u202e", "\\x85", "\\u2028", "\\u200b", "\\r", "\\t"):
            self.assertIn(escaped, text)
        self.assertTrue(text.startswith("a\\nb\\x1b[31mred"))

    def test_text_that_is_blank_after_cleaning_is_refused(self):
        for text in ("", "   ", "\t\n \r\n"):
            with self.subTest(text=text), self.assertRaises(history.HistoryError):
                history.append_entry(self.folder, "o1", text, now=NOW, commit="")
        self.assertFalse(self.file.exists())

    def test_invalid_ids_are_refused(self):
        for bad in ("../x", "a/b", "", "A", "a" * 65, "x.md", "a\nb"):
            with self.subTest(id=bad), self.assertRaises(history.HistoryError):
                history.append_entry(self.folder, bad, "x", now=NOW, commit="")
        self.assertFalse(self.hdir.exists())

    def test_a_symlinked_history_folder_is_refused_and_nothing_is_written_through_it(self):
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        symlink_or_skip(elsewhere, self.hdir)
        with self.assertRaises(history.HistoryError) as ctx:
            history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        self.assertIn("history", str(ctx.exception))
        self.assertEqual(os.listdir(str(elsewhere)), [])
        self.assertEqual(history.read_entries(self.folder, "o1"), ([], 0))

    def test_a_history_that_is_a_file_or_a_dangling_symlink_is_refused(self):
        self.hdir.write_text("not a folder", encoding="utf-8")
        with self.assertRaises(history.HistoryError):
            history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        self.assertEqual(self.hdir.read_text(encoding="utf-8"), "not a folder")
        self.hdir.unlink()
        symlink_or_skip(self.root / "missing", self.hdir)
        with self.assertRaises(history.HistoryError):
            history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        self.assertFalse((self.root / "missing").exists())

    def test_a_symlinked_entry_file_is_refused_and_its_target_is_untouched(self):
        self.hdir.mkdir()
        target = self.root / "target.md"
        target.write_text("precious\n", encoding="utf-8")
        symlink_or_skip(target, self.file)
        with self.assertRaises(history.HistoryError):
            history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        self.assertEqual(target.read_text(encoding="utf-8"), "precious\n")
        self.assertEqual(history.read_entries(self.folder, "o1"), ([], 0))
        self.file.unlink()
        symlink_or_skip(self.root / "dangling", self.file)
        with self.assertRaises(history.HistoryError):
            history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        self.assertFalse((self.root / "dangling").exists())

    def test_a_hard_linked_entry_file_is_refused(self):
        self.hdir.mkdir()
        idea = self.folder / "o1.md"
        before = idea.read_bytes()
        try:
            os.link(str(idea), str(self.file))
        except (OSError, NotImplementedError, AttributeError):
            raise unittest.SkipTest("this platform cannot create hard links")
        with self.assertRaises(history.HistoryError) as ctx:
            history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        self.assertIn("hard link", str(ctx.exception))
        self.assertEqual(idea.read_bytes(), before)

    def test_a_fifo_entry_file_is_refused_without_hanging(self):
        self.hdir.mkdir()
        make_fifo_or_skip(self.file)
        with self.assertRaises(history.HistoryError):
            finishes(self, lambda: history.append_entry(self.folder, "o1", "x", now=NOW, commit=""))
        self.assertEqual(finishes(self, lambda: history.read_entries(self.folder, "o1")), ([], 0))

    def test_a_directory_as_entry_file_is_refused(self):
        self.file.mkdir(parents=True)
        with self.assertRaises(history.HistoryError):
            history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        self.assertEqual(history.read_entries(self.folder, "o1"), ([], 0))

    def test_a_missing_folder_or_a_failed_write_is_a_history_error(self):
        with self.assertRaises(history.HistoryError):
            history.append_entry(self.root / "missing", "o1", "x", now=NOW, commit="")
        not_a_folder = self.root / "file"
        not_a_folder.write_text("x", encoding="utf-8")
        with self.assertRaises(history.HistoryError):
            history.append_entry(not_a_folder, "o1", "x", now=NOW, commit="")
        with mock.patch.object(history.os, "lstat", side_effect=PermissionError(13, "denied")):
            with self.assertRaises(history.HistoryError):
                history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        def no_space(fd, *args, **kwargs):
            os.close(fd)
            raise OSError(28, "No space left on device")

        with mock.patch.object(history.os, "fdopen", no_space):
            with self.assertRaises(history.HistoryError) as ctx:
                history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        self.assertIn("ENOSPC", str(ctx.exception))

    def test_the_file_never_grows_past_max_bytes(self):
        self.hdir.mkdir()
        filler = (entry_line("2026-01-01 00:00", "no commit", "f" * 100) + "\n").encode("utf-8")
        data = filler * (history.MAX_BYTES // len(filler))
        self.file.write_bytes(data)
        line = history.append_entry(self.folder, "o1", "fits", now=NOW, commit="")
        self.assertLessEqual(self.file.stat().st_size, history.MAX_BYTES)
        data += (line + "\n").encode("utf-8")
        while len(data) + len(filler) <= history.MAX_BYTES:
            data += filler
        self.file.write_bytes(data)
        with self.assertRaises(history.HistoryError) as ctx:
            history.append_entry(self.folder, "o1", "y" * 300, now=NOW, commit="")
        self.assertIn("full", str(ctx.exception))
        self.assertEqual(self.file.read_bytes(), data)

    def test_the_subfolder_is_invisible_to_the_loader_and_the_hook(self):
        history.append_entry(self.folder, "o1", "secret text from the log", now=NOW, commit="")
        (self.hdir / "evil.md").write_text("---\ntitle: planted\nparent: root\n---\n", encoding="utf-8")
        nodes, warnings = load_folder(self.folder)
        self.assertEqual(sorted(n.id for n in nodes), ["o1", "o2", "q1", "root"])
        self.assertEqual(warnings, [])
        self.assertEqual(run_main(["changes", self.folder]), (0, "", ""))

    def test_the_hook_and_the_card_module_never_load_history_or_subprocess(self):
        history.append_entry(self.folder, "o1", "x", now=NOW, commit="")
        (self.root / "brainstorms").mkdir()
        shutil.move(str(self.folder), str(self.root / "brainstorms" / "bs"))
        app = Path(history.__file__).resolve().parent.parent
        done = subprocess.run([sys.executable, "-X", "importtime", str(app / "ideamap.py"), "changes"],
                              cwd=str(self.root), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=60)
        self.assertEqual((done.returncode, done.stdout), (0, b""))
        names = {line.rsplit("|", 1)[1].strip() for line in done.stderr.decode().splitlines()
                 if line.startswith("import time:")}
        self.assertIn("ideamap_lib.activity", names)
        self.assertEqual(sorted(names & {"ideamap_lib.history", "subprocess"}), [])
        code = ("import sys; sys.path.insert(0, %r); import ideamap_lib.card; "
                "print(sorted(m for m in ('ideamap_lib.history', 'subprocess') if m in sys.modules))" % str(app))
        done = subprocess.run([sys.executable, "-I", "-c", code], stdout=subprocess.PIPE, timeout=60)
        self.assertEqual(done.stdout.decode().strip(), "[]")


class ReadTests(HistoryCase):
    def write_lines(self, lines) -> None:
        self.hdir.mkdir(exist_ok=True)
        self.file.write_text("".join(line + "\n" for line in lines), encoding="utf-8")

    def test_missing_folder_or_file_gives_nothing(self):
        self.assertEqual(history.read_entries(self.folder, "o1"), ([], 0))
        self.hdir.mkdir()
        self.assertEqual(history.read_entries(self.folder, "o1"), ([], 0))
        self.assertEqual(history.read_entries(self.root / "nope", "o1"), ([], 0))
        self.assertEqual(history.read_entries(self.folder, "../o1"), ([], 0))

    def test_entries_come_newest_first_with_time_commit_and_text(self):
        history.append_entry(self.folder, "o1", "first", now=datetime(2026, 1, 1, 10, 0), commit="")
        history.append_entry(self.folder, "o1", "second", now=datetime(2026, 1, 2, 11, 30), commit='abc1234 "s"')
        entries, total = history.read_entries(self.folder, "o1")
        self.assertEqual(total, 2)
        self.assertEqual(entries, [
            {"time": "2026-01-02 11:30", "commit": 'abc1234 "s"', "text": "second"},
            {"time": "2026-01-01 10:00", "commit": "", "text": "first"},
        ])

    def test_malformed_lines_are_skipped(self):
        good = entry_line("2026-11-28 10:00", "no commit", "good")
        self.write_lines([
            "# History of o1",
            "",
            good,
            "- 2026-13-01 10:00" + SEP + "c" + SEP + "bad month",
            "- 2026-02-30 10:00" + SEP + "c" + SEP + "no such day",
            "- 2026-11-28 24:00" + SEP + "c" + SEP + "bad hour",
            "- 2026-11-28 10:00" + SEP + "only one separator",
            "- 2026-11-28 10:00 - c - plain dashes",
            "- ٢٠٢٦-11-28 10:00" + SEP + "c" + SEP + "arabic digits",
            "-  2026-11-28 10:00" + SEP + "c" + SEP + "two spaces",
            "2026-11-28 10:00" + SEP + "c" + SEP + "no dash",
            entry_line("2026-11-28 10:00", "c", "x" * 5000),
            "\x00\xff garbage",
        ])
        entries, total = history.read_entries(self.folder, "o1")
        self.assertEqual(total, 1)
        self.assertEqual(entries, [{"time": "2026-11-28 10:00", "commit": "", "text": "good"}])

    def test_hand_written_control_characters_are_escaped_on_reading(self):
        self.write_lines([entry_line("2026-11-28 10:00", "c\x1bd", "t\x1b[2Jx\u202ey")])
        entries, _ = history.read_entries(self.folder, "o1")
        self.assertEqual(entries[0]["commit"], "c\\x1bd")
        self.assertEqual(entries[0]["text"], "t\\x1b[2Jx\\u202ey")

    def test_crlf_and_invalid_utf8_lines(self):
        self.hdir.mkdir()
        self.file.write_bytes(
            entry_line("2026-11-28 10:00", "no commit", "crlf").encode("utf-8") + b"\r\n"
            + entry_line("2026-11-28 10:01", "no commit", "bad \xff byte").encode("utf-8").replace(b"\xc3\xbf", b"\xff")
            + b"\n"
        )
        entries, total = history.read_entries(self.folder, "o1")
        self.assertEqual(total, 2)
        self.assertEqual(entries[1]["text"], "crlf")
        self.assertTrue(entries[0]["text"].startswith("bad "))

    def test_limit_is_honoured_and_total_counts_every_entry(self):
        self.write_lines([entry_line("2026-11-28 10:%02d" % i, "no commit", "n%d" % i) for i in range(30)])
        entries, total = history.read_entries(self.folder, "o1", limit=5)
        self.assertEqual(total, 30)
        self.assertEqual([e["text"] for e in entries], ["n29", "n28", "n27", "n26", "n25"])
        self.assertEqual(history.read_entries(self.folder, "o1", limit=0), ([], 30))
        self.assertEqual(len(history.read_entries(self.folder, "o1")[0]), 30)

    def test_a_planted_5mb_file_is_read_only_up_to_max_bytes_from_its_end(self):
        self.hdir.mkdir()
        old = (entry_line("2020-01-01 00:00", "no commit", "old " + "o" * 200) + "\n").encode("utf-8")
        new = (entry_line("2026-11-28 10:00", "no commit", "new") + "\n").encode("utf-8")
        tail = new * (history.MAX_BYTES // len(new) // 2)
        self.file.write_bytes(old * (5 * 1024 * 1024 // len(old)) + tail)
        sizes = []
        real_read = os.read

        def counting_read(fd, n):
            data = real_read(fd, n)
            sizes.append(len(data))
            return data

        started = time.monotonic()
        with mock.patch("os.read", counting_read):
            entries, total = history.read_entries(self.folder, "o1")
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertEqual(entries[0]["text"], "new")
        self.assertGreaterEqual(total, len(tail) // len(new))
        self.assertLess(total, history.MAX_BYTES // len(new))  # nothing from before the last MAX_BYTES
        self.assertTrue(all(e["time"] in ("2026-11-28 10:00", "2020-01-01 00:00") for e in entries))
        self.assertGreater(len(sizes), 0)
        self.assertLessEqual(sum(sizes), history.MAX_BYTES)

    def test_a_torn_first_line_after_the_cut_is_skipped(self):
        self.hdir.mkdir()
        fragment = entry_line("2026-02-02 02:02", "no commit", "torn")  # would parse if it were kept
        filler = (entry_line("2026-11-28 10:00", "no commit", "kept") + "\n").encode("utf-8")
        body = (fragment + "\n").encode("utf-8")
        kept = 0
        while len(body) + len(filler) < history.MAX_BYTES:  # leaves room for the last line's "\n"
            body += filler
            kept += 1
        body += b"x" * (history.MAX_BYTES - len(body) - 1) + b"\n"
        self.assertEqual(len(body), history.MAX_BYTES)
        # the cut falls exactly where the fragment starts: the bytes before it on its line are not read
        self.file.write_bytes((entry_line("2020-01-01 00:00", "no commit", "older") + "\n").encode("utf-8")
                              + b"junk-before-the-fragment " + body)
        entries, total = history.read_entries(self.folder, "o1", limit=100000)
        texts = {e["text"] for e in entries}
        self.assertEqual(texts, {"kept"})
        self.assertEqual(total, kept)

    def test_a_symlinked_history_folder_is_not_read(self):
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        (elsewhere / "o1.md").write_text(entry_line("2026-11-28 10:00", "c", "planted") + "\n", encoding="utf-8")
        symlink_or_skip(elsewhere, self.hdir)
        self.assertEqual(history.read_entries(self.folder, "o1"), ([], 0))


GIT_ENV = {
    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",  # the user's own git config stays out of the tests
    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
}


@unittest.skipUnless(HAS_GIT, "git is not on PATH")
class GitCommitTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(os.path.realpath(tmp.name))
        self.repo = self.root / "repo"
        self.repo.mkdir()
        patcher = mock.patch.dict(os.environ, dict(GIT_ENV, GIT_CEILING_DIRECTORIES=str(self.root)))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.git("init", "-q")
        self.folder = self.repo / "brainstorms" / "bs"
        self.folder.mkdir(parents=True)
        (self.folder / "root.md").write_text("root\n", encoding="utf-8")
        (self.folder / "z-notes.txt").write_text("notes\n", encoding="utf-8")
        self.git("add", ".")
        self.commit("first subject")

    def git(self, *args: str, data: bytes = None) -> str:
        done = subprocess.run(["git", "-C", str(self.repo)] + list(args), input=data, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=30, check=True)
        return done.stdout.decode("utf-8", "replace").strip()

    def commit(self, message: str) -> None:
        self.git("commit", "-q", "--allow-empty", "--cleanup=verbatim", "-F", "-", data=message.encode("utf-8"))

    def head(self) -> str:
        return self.git("rev-parse", "--short", "HEAD")

    def test_a_clean_repo_gives_the_short_hash_and_the_subject(self):
        self.assertRegex(self.head(), r"\A[0-9a-f]{7,40}\Z")
        self.assertEqual(history.git_commit(self.folder), '%s "first subject"' % self.head())
        self.assertEqual(history.git_commit(self.repo), '%s "first subject"' % self.head())

    def test_uncommitted_changes_to_tracked_files_are_flagged_untracked_files_are_not(self):
        (self.folder / "new.md").write_text("untracked\n", encoding="utf-8")
        self.assertEqual(history.git_commit(self.folder), '%s "first subject"' % self.head())
        (self.folder / "root.md").write_text("changed\n", encoding="utf-8")
        self.assertEqual(history.git_commit(self.folder), '%s "first subject" (uncommitted changes)' % self.head())

    def test_a_folder_outside_any_repo_or_missing_gives_nothing(self):
        outside = self.root / "outside"
        outside.mkdir()
        self.assertEqual(history.git_commit(outside), "")
        self.assertEqual(history.git_commit(self.root / "missing"), "")

    def test_a_repo_without_commits_gives_nothing(self):
        empty = self.root / "empty"
        empty.mkdir()
        subprocess.run(["git", "-C", str(empty), "init", "-q"], check=True, timeout=30)
        self.assertEqual(history.git_commit(empty), "")

    def test_no_git_a_timeout_or_any_error_gives_nothing(self):
        with mock.patch.dict(os.environ, {"PATH": str(self.root / "no-bin")}):
            self.assertEqual(history.git_commit(self.folder), "")
        for error in (OSError("boom"), ValueError("bad"), RuntimeError("x")):
            with self.subTest(error=type(error).__name__):
                with mock.patch.object(history.subprocess, "Popen", side_effect=error):
                    self.assertEqual(history.git_commit(self.folder), "")

    def spy_popen(self):
        """Patch `subprocess.Popen` in history with a recording subclass; return the list of (args, kwargs)."""
        calls = []

        class Spy(subprocess.Popen):
            def __init__(self, args, **kw):
                calls.append((args, kw))
                super().__init__(args, **kw)

        patcher = mock.patch.object(history.subprocess, "Popen", Spy)
        patcher.start()
        self.addCleanup(patcher.stop)
        return calls

    @staticmethod
    def commands(calls):
        return [args[args.index("--no-optional-locks") + 1:] for args, _ in calls]

    def test_git_is_run_hardened_without_a_shell(self):
        calls = self.spy_popen()
        history.git_commit(self.folder)
        self.assertGreaterEqual(len(calls), 3)
        self.assertEqual(history.GIT_TIMEOUT, 3)
        for args, kw in calls:
            self.assertIsInstance(args, list)
            self.assertEqual(args[0], "git")
            joined = " ".join(args)
            self.assertIn("-c core.fsmonitor=false", joined)
            self.assertIn("--no-optional-locks", args)
            self.assertIn("--no-pager", args)
            self.assertFalse(kw.get("shell", False))
            self.assertEqual(kw["stdin"], subprocess.DEVNULL)
            self.assertEqual(kw["stdout"], subprocess.PIPE)
            self.assertEqual(kw["stderr"], subprocess.DEVNULL)
            self.assertEqual(kw["env"]["GIT_TERMINAL_PROMPT"], "0")
            self.assertEqual(kw["env"]["GIT_NO_LAZY_FETCH"], "1")
            if hasattr(os, "killpg"):
                self.assertTrue(kw.get("start_new_session"))
        commands = self.commands(calls)
        self.assertIn(["rev-parse", "--short", "HEAD"], commands)
        self.assertTrue(any(c[:2] == ["log", "-1"] and "--format=%s" in c and "--no-show-signature" in c
                            for c in commands), commands)
        self.assertTrue(any(c[:3] == ["status", "--porcelain", "--untracked-files=no"] for c in commands), commands)

    def test_a_hostile_subject_is_sanitised_and_capped(self):
        self.commit("evil\x1b[31m red\u202e rtl" + SEP + "sep\x85nel\u2028ls\u200b " + "w" * 300 + "\n\nbody\nmore")
        found = history.git_commit(self.folder)
        self.assertTrue(found.startswith(self.head() + ' "'), found)
        subject = found[len(self.head()) + 2:-1]
        self.assertTrue(found.endswith('"'))
        self.assertLessEqual(len(subject), 80)
        self.assertNotIn(SEP, found)
        self.assertTrue(all(ch.isprintable() for ch in found), found)
        self.assertTrue(subject.startswith("evil\\x1b[31m red\\u202e rtl"), subject)
        line = history.append_entry(self.folder, "root", "x", now=NOW)
        self.assertEqual(len(line.split(SEP)), 3)

    def test_a_subject_that_is_not_utf8_keeps_the_hash(self):
        self.git("-c", "i18n.commitEncoding=latin-1", "commit", "-q", "--allow-empty", "-F", "-",
                 data="caf\xe9 subject".encode("latin-1"))
        # git re-encodes to UTF-8 when it knows the encoding
        self.assertEqual(history.git_commit(self.folder), '%s "caf\xe9 subject"' % self.head())
        raw = self.root / "raw.txt"
        tree = self.git("rev-parse", "HEAD^{tree}")
        raw.write_bytes(b"tree " + tree.encode() + b"\nauthor t <t@e> 1700000000 +0000\n"
                        b"committer t <t@e> 1700000000 +0000\n\nbad \xff\xfe subject\n")
        self.git("update-ref", "HEAD", self.git("hash-object", "-t", "commit", "-w", str(raw)))
        # invalid bytes become U+FFFD (printable); the hash and the rest of the subject stay
        self.assertEqual(history.git_commit(self.folder), '%s "bad \ufffd\ufffd subject"' % self.head())

    def test_a_wide_subject_is_cut_by_characters_not_by_display_width(self):
        self.commit("\u6f22" * 50 + " end")  # 54 characters, 104 columns
        self.assertEqual(history.git_commit(self.folder), '%s "%s end"' % (self.head(), "\u6f22" * 50))
        self.commit("\u6f22" * 100)
        self.assertEqual(history.git_commit(self.folder), '%s "%s\u2026"' % (self.head(), "\u6f22" * 79))

    def test_a_huge_subject_is_bounded_by_git_and_returns_quickly(self):
        raw = self.root / "huge.txt"
        tree = self.git("rev-parse", "HEAD^{tree}")
        raw.write_bytes(b"tree " + tree.encode() + b"\nauthor t <t@e> 1700000000 +0000\n"
                        b"committer t <t@e> 1700000000 +0000\n\n\xff" + b"\xe6\xbc\xa2\x1b" * (5 << 20) + b"\n")
        self.git("update-ref", "HEAD", self.git("hash-object", "-t", "commit", "-w", str(raw)))
        head = self.head()
        tracemalloc.start()
        try:
            started = time.monotonic()
            found = history.git_commit(self.folder)
            elapsed = time.monotonic() - started
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        self.assertLess(elapsed, 5.0)
        self.assertTrue(found.startswith(head + ' "\ufffd\u6f22\\x1b'), found[:100])  # cut output decoded too
        self.assertLessEqual(len(found), len(head) + 3 + history.MAX_SUBJECT)
        self.assertLess(peak, 2 * 1024 * 1024)  # never the 20 MB subject: only MAX_GIT_OUTPUT bytes of it are read

    def test_the_callers_git_dir_never_redirects_git(self):
        other = self.root / "other"
        other.mkdir()
        subprocess.run(["git", "-C", str(other), "init", "-q"], check=True, timeout=30)
        subprocess.run(["git", "-C", str(other), "commit", "-q", "--allow-empty", "-m", "other repo"], check=True,
                       timeout=30)
        env = {"GIT_DIR": str(other / ".git"), "GIT_WORK_TREE": str(other),
               "GIT_INDEX_FILE": str(other / ".git" / "index")}
        with mock.patch.dict(os.environ, env):
            found = history.git_commit(self.folder)
        self.assertEqual(found, '%s "first subject"' % self.head())

    @unittest.skipUnless(hasattr(os, "killpg"), "no process groups on this platform")
    def test_a_timeout_kills_git_and_everything_it_started(self):
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        pid_file = self.root / "grandchild.pid"
        fake = bin_dir / "git"
        fake.write_text("#!/bin/sh\nsleep 30 &\necho $! > '%s'\nsleep 30\n" % pid_file, encoding="utf-8")
        fake.chmod(0o755)
        pid = None
        try:
            with mock.patch.dict(os.environ, {"PATH": "%s%s/bin%s/usr/bin" % (bin_dir, os.pathsep, os.pathsep)}), \
                    mock.patch.object(history, "GIT_TIMEOUT", 0.5):
                started = time.monotonic()
                self.assertEqual(history.git_commit(self.folder), "")
                self.assertLess(time.monotonic() - started, 5.0)
            pid = int(pid_file.read_text(encoding="utf-8"))
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    break
                time.sleep(0.05)
            else:
                self.fail("the grandchild %d outlived the timeout" % pid)
        finally:
            if pid is not None:
                try:
                    os.kill(pid, 9)
                except OSError:
                    pass

    def fake_git(self):
        """Put a stand-in `git` first on PATH: it answers rev-parse and config, prints a subject for log and one changed
        file for status; IDEAMAP_TEST_HANG=log|status makes that command print a little and then hang (with a
        grandchild), IDEAMAP_TEST_BIG=1 makes status print more than MAX_GIT_OUTPUT. Returns the pid file."""
        bin_dir = self.root / "fakebin"
        bin_dir.mkdir()
        pids = self.root / "fake.pids"
        script = bin_dir / "git"
        script.write_text(
            "#!/bin/sh\n"
            "cmd=\n"
            "for a in \"$@\"; do case \"$a\" in\n"
            "  rev-parse) echo 1234567; exit 0;;\n"
            "  config) exit 1;;\n"
            "  log|status) cmd=$a;;\n"
            "esac; done\n"
            "if [ \"$cmd\" = \"$IDEAMAP_TEST_HANG\" ]; then echo partial; sleep 30 & echo $! >> '%s'; sleep 30; fi\n"
            "if [ \"$cmd\" = log ]; then echo 'a subject'; fi\n"
            "if [ \"$cmd\" = status ]; then\n"
            "  if [ -n \"$IDEAMAP_TEST_BIG\" ]; then head -c 70000 /dev/zero | tr '\\000' x; fi\n"
            "  echo ' M f'\n"
            "fi\n" % pids, encoding="utf-8")
        script.chmod(0o755)
        patcher = mock.patch.dict(os.environ, {"PATH": "%s%s/bin%s/usr/bin" % (bin_dir, os.pathsep, os.pathsep)})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.kill_listed, pids)
        return pids

    @staticmethod
    def kill_listed(pids: Path) -> None:
        if pids.exists():
            for line in pids.read_text(encoding="utf-8").split():
                try:
                    os.kill(int(line), 9)
                except (OSError, ValueError):
                    pass

    def test_the_stand_in_git_answers_as_a_dirty_repository(self):
        self.fake_git()
        self.assertEqual(history.git_commit(self.folder), '1234567 "a subject" (uncommitted changes)')

    @unittest.skipUnless(hasattr(os, "killpg"), "no process groups on this platform")
    def test_a_timeout_is_a_timeout_even_after_partial_output(self):
        self.fake_git()
        with mock.patch.object(history, "GIT_TIMEOUT", 0.5):
            with mock.patch.dict(os.environ, {"IDEAMAP_TEST_HANG": "status"}):
                self.assertIsNone(history._run_git(str(self.folder), "status"))
                # a status that timed out says nothing: no note, though it had printed something
                self.assertEqual(history.git_commit(self.folder), '1234567 "a subject"')
            with mock.patch.dict(os.environ, {"IDEAMAP_TEST_HANG": "log"}):
                # a log that timed out is no subject at all, never an empty or partial one: the whole commit is ""
                self.assertEqual(history.git_commit(self.folder), "")

    def test_a_status_too_long_to_read_still_counts_as_changes(self):
        self.fake_git()
        with mock.patch.dict(os.environ, {"IDEAMAP_TEST_BIG": "1"}):
            code, text = history._run_git(str(self.folder), "status")
            self.assertEqual((code, len(text)), (history.OVERFLOW, history.MAX_GIT_OUTPUT))
            self.assertEqual(history.git_commit(self.folder), '1234567 "a subject" (uncommitted changes)')

    def test_the_promisor_check_fails_closed(self):
        # whatever keeps the config check from answering, log and status are not run
        real = history._run_git
        for answer in (None, (128, ""), (history.OVERFLOW, "x" * 10), (2, "")):
            with self.subTest(answer=answer):
                ran = []

                def fake(folder, *command):
                    ran.append(command[0])
                    if command[:2] == ("config", "--get-regexp"):
                        return answer
                    return real(folder, *command)

                with mock.patch.object(history, "_run_git", fake):
                    self.assertTrue(history._repo_is_promisor(str(self.folder)))
                    self.assertEqual(history.git_commit(self.folder), self.head())
                self.assertNotIn("log", ran)
                self.assertNotIn("status", ran)

    PROMISOR_KEYS = ("promisor", "partialclonefilter", "mixed-case")

    def promisor_repo(self, name: str, mode: str, gitfile: bool = False, key: str = "promisor"):
        """A repository whose remote is a promisor and whose HEAD names a missing commit: git would fetch it.

        `mode` "uploadpack": a local remote whose upload-pack program is a marker script; "ssh": an ssh remote whose
        ssh command is one. With `gitfile`, the brainstorm sits in a project whose ``.git`` is a file pointing at it.
        `key` makes the remote a promisor: ``remote.origin.promisor=true``, or only ``partialclonefilter=blob:none``
        (git turns that into a promisor remote on its own), or that key spelled ``[Remote "origin"] PartialCloneFilter``.
        Returns (folder to ask git_commit about, marker file).
        """
        repo = self.root / name
        repo.mkdir()
        run = lambda *a: subprocess.run(["git", "-C", str(repo)] + list(a), check=True, timeout=30,
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        run("init", "-q")
        folder = repo / "brainstorms" / "bs"
        folder.mkdir(parents=True)
        (folder / "root.md").write_text("root\n", encoding="utf-8")
        run("add", ".")
        run("commit", "-q", "-m", "real")
        marker = self.root / ("marker-" + name)
        script = self.root / ("fetch-" + name + ".sh")
        script.write_text("#!/bin/sh\ntouch '%s'\nexit 1\n" % marker, encoding="utf-8")
        script.chmod(0o755)
        if key == "promisor":
            run("config", "remote.origin.promisor", "true")
        elif key == "partialclonefilter":
            run("config", "remote.origin.partialclonefilter", "blob:none")
        else:
            with open(str(repo / ".git" / "config"), "a", encoding="utf-8") as config:
                config.write('[Remote "origin"]\n\tPartialCloneFilter = blob:none\n')
        if mode == "ssh":
            run("config", "remote.origin.url", "ssh://example.invalid/x")
            run("config", "core.sshCommand", str(script))
        else:
            remote = self.root / ("remote-" + name)
            remote.mkdir()
            run("config", "remote.origin.url", str(remote))
            run("config", "remote.origin.uploadpack", str(script))
        branch = run("symbolic-ref", "--short", "HEAD").stdout.decode().strip()
        (repo / ".git" / "refs" / "heads" / branch).write_text("1234567890abcdef1234567890abcdef12345678\n")
        if gitfile:
            project = self.root / (name + "-project")
            folder = project / "brainstorms" / "bs"
            folder.mkdir(parents=True)
            (project / ".git").write_text("gitdir: %s\n" % (repo / ".git"), encoding="utf-8")
        return folder, marker

    def test_a_promisor_remote_never_gets_a_lazy_fetch(self):
        for key in self.PROMISOR_KEYS:
            for mode in ("uploadpack", "ssh"):
                for gitfile in (False, True):
                    with self.subTest(key=key, mode=mode, gitfile=gitfile):
                        folder, marker = self.promisor_repo("p-%s-%s-%d" % (key, mode, gitfile), mode, gitfile, key)
                        self.assertEqual(history.git_commit(folder), "1234567")  # the hash only: no log, no status
                        self.assertFalse(marker.exists(), "git ran the %s script" % mode)

    def test_no_lazy_fetch_alone_stops_the_fetch(self):
        # as if the promisor check missed the repository: GIT_NO_LAZY_FETCH must still keep git from fetching
        with mock.patch.object(history, "_repo_is_promisor", return_value=False):
            for mode in ("uploadpack", "ssh"):
                with self.subTest(mode=mode):
                    folder, marker = self.promisor_repo("e-" + mode, mode)
                    history.git_commit(folder)
                    self.assertFalse(marker.exists(), "git ran the %s script" % mode)

    def test_the_promisor_check_alone_keeps_log_and_status_from_running(self):
        # as if git ignored GIT_NO_LAZY_FETCH (older than 2.44): the variable is not set at all here, so only the config
        # check stands between git and the fetch, and no command that could fetch is run
        env = {k: v for k, v in history._GIT_ENV.items() if k != "GIT_NO_LAZY_FETCH"}
        with mock.patch.object(history, "_GIT_ENV", env):
            for key in self.PROMISOR_KEYS:
                for mode in ("uploadpack", "ssh"):
                    with self.subTest(key=key, mode=mode):
                        folder, marker = self.promisor_repo("a-%s-%s" % (key, mode), mode, key=key)
                        calls = self.spy_popen()
                        self.assertEqual(history.git_commit(folder), "1234567")
                        ran = [c[0] for c in self.commands(calls)]
                        self.assertNotIn("log", ran)
                        self.assertNotIn("status", ran)
                        self.assertTrue(all("GIT_NO_LAZY_FETCH" not in kw["env"] for _, kw in calls))
                        self.assertFalse(marker.exists(), "git ran the %s script" % mode)
        folder, marker = self.promisor_repo("c-uploadpack", "uploadpack")
        self.assertTrue(history._repo_is_promisor(str(folder)))
        self.assertFalse(history._repo_is_promisor(str(self.folder)))
        subprocess.run(["git", "-C", str(self.repo), "config", "extensions.partialClone", "origin"], check=True,
                       timeout=30)
        self.assertTrue(history._repo_is_promisor(str(self.folder)))
        self.assertFalse(marker.exists())

    def test_every_promisor_config_key_is_recognised(self):
        # each key of _PROMISOR_KEYS on its own makes the check answer True (core.partialclonefilter: the filter key of
        # the first partial clones, which current git no longer fetches for, so the lazy-fetch tests cannot cover it)
        for number, (key, value) in enumerate((("remote.origin.promisor", "true"),
                                               ("remote.origin.partialclonefilter", "blob:none"),
                                               ("extensions.partialClone", "origin"),
                                               ("core.partialclonefilter", "blob:none"))):
            with self.subTest(key=key):
                repo = self.root / ("keys-%d" % number)
                repo.mkdir()
                subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True, timeout=30)
                self.assertFalse(history._repo_is_promisor(str(repo)))
                subprocess.run(["git", "-C", str(repo), "config", key, value], check=True, timeout=30)
                self.assertTrue(history._repo_is_promisor(str(repo)), key)

    def test_the_lazy_fetch_does_run_without_the_guards(self):
        # the tests above are only worth something if plain git really runs the scripts here
        for key in self.PROMISOR_KEYS:
            for mode in ("uploadpack", "ssh"):
                with self.subTest(key=key, mode=mode):
                    folder, marker = self.promisor_repo("u-%s-%s" % (key, mode), mode, key=key)
                    env = {k: v for k, v in os.environ.items() if k != "GIT_NO_LAZY_FETCH"}
                    subprocess.run(["git", "-C", str(folder), "log", "-1", "--format=%s"], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30)
                    self.assertTrue(marker.exists(), (key, mode))

    def hostile_config(self, filters: bool = True):
        """Point every config hook that git could run at a script that leaves a marker file; return the markers.

        Without `filters` the repository defines no filter driver, so `git_commit` does run `status`.
        """
        # first a signed commit (git verifies a signature only when there is one) and stat-dirty tracked files
        tree = self.git("rev-parse", "HEAD^{tree}")
        raw = self.root / "signed.txt"
        raw.write_bytes(b"tree " + tree.encode() + b"\nparent " + self.git("rev-parse", "HEAD").encode()
                        + b"\nauthor t <t@e> 1700000000 +0000\ncommitter t <t@e> 1700000000 +0000\n"
                        b"gpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nsigned\n")
        self.git("update-ref", "HEAD", self.git("hash-object", "-t", "commit", "-w", str(raw)))
        for name in ("root.md", "z-notes.txt"):
            os.utime(str(self.folder / name), (1577836800, 1577836800))
        markers = {}
        for name in ("fsmonitor", "filter", "process", "gpg", "hook", "pager", "pagerstatus", "editor"):
            script = self.root / ("%s.sh" % name)
            marker = self.root / ("marker-%s" % name)
            script.write_text("#!/bin/sh\ntouch '%s'\n" % marker, encoding="utf-8")  # never waits for input
            script.chmod(0o755)
            markers[name] = (script, marker)
        hooks = self.root / "hooks"
        hooks.mkdir()
        for hook in ("post-index-change", "post-checkout", "pre-commit", "reference-transaction"):
            shutil.copy(str(markers["hook"][0]), str(hooks / hook))
        settings = {
            "core.fsmonitor": markers["fsmonitor"][0],
            "filter.evil.clean": markers["filter"][0],
            "filter.evil.smudge": markers["filter"][0],
            "filter.proc.process": markers["process"][0],
            "log.showSignature": "true",
            "gpg.program": markers["gpg"][0],
            "core.pager": markers["pager"][0],
            "pager.status": markers["pagerstatus"][0],
            "pager.log": markers["pagerstatus"][0],
            "core.editor": markers["editor"][0],
            "sequence.editor": markers["editor"][0],
            "core.hooksPath": hooks,  # last: from here on every hook git runs leaves a marker
        }
        if not filters:
            settings = {key: value for key, value in settings.items() if not key.startswith("filter.")}
            del markers["filter"], markers["process"]
        for key, value in settings.items():
            self.git("config", key, str(value))
        if filters:
            (self.repo / ".git" / "info").mkdir(exist_ok=True)
            (self.repo / ".git" / "info" / "attributes").write_text("*.md filter=evil\n*.txt filter=proc\n",
                                                                    encoding="utf-8")
        return {name: marker for name, (_, marker) in markers.items()}

    def test_a_hostile_git_config_never_gets_code_run(self):
        markers = self.hostile_config()
        found = history.git_commit(self.folder)
        self.assertTrue(found.startswith(self.head() + ' "signed"'), found)
        for name, marker in markers.items():
            self.assertFalse(marker.exists(), "git ran the %s script" % name)

    def test_a_hostile_git_config_without_filters_gets_status_run_but_no_code(self):
        markers = self.hostile_config(filters=False)
        (self.folder / "root.md").write_text("changed\n", encoding="utf-8")
        os.utime(str(self.folder / "z-notes.txt"), (1577836800, 1577836800))
        found = history.git_commit(self.folder)
        self.assertEqual(found, '%s "signed" (uncommitted changes)' % self.head())  # status did run
        for name, marker in markers.items():
            self.assertFalse(marker.exists(), "git ran the %s script" % name)

    def test_the_marker_scripts_do_run_without_the_hardening(self):
        # the test above is only worth something if these settings make plain git commands run the scripts
        markers = self.hostile_config()
        env = dict(os.environ, GIT_PAGER="cat")
        attributes = self.repo / ".git" / "info" / "attributes"

        def plain_git(*args: str) -> None:
            subprocess.run(["git", "-C", str(self.repo)] + list(args), stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env, timeout=30)

        # the process filter dies at once and status gives up there, so it gets a run of its own
        attributes.write_text("*.txt filter=proc\n", encoding="utf-8")
        plain_git("status", "--porcelain")
        attributes.write_text("*.md filter=evil\n", encoding="utf-8")
        plain_git("status", "--porcelain")
        plain_git("log", "-1", "--format=%s")
        for name in ("fsmonitor", "filter", "process", "gpg", "hook"):
            self.assertTrue(markers[name].exists(), name)


class CardHistoryLineTests(HistoryCase):
    def test_history_summary_gives_the_count_and_the_latest_time_only(self):
        self.assertIsNone(history.summary(self.folder, "o1"))
        history.append_entry(self.folder, "o1", "first secret", now=datetime(2026, 1, 1, 10, 0), commit="")
        history.append_entry(self.folder, "o1", "second secret", now=datetime(2026, 1, 2, 11, 30), commit="")
        self.assertEqual(history.summary(self.folder, "o1"), (2, "2026-01-02 11:30"))


if __name__ == "__main__":
    unittest.main()
