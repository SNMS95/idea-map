import os
import shutil
import subprocess
import tempfile
import threading
import time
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
HOSTILE = "a\nb\x1b[31mred‮evil\x85nel ls" + SEP + "c​d\r\n\tend"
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
        self.assertEqual((history.HISTORY_DIR, history.MAX_BYTES, history.MAX_ENTRY), ("history", 200 * 1024, 300))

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
        for raw in ("\n", "\x1b", "‮", "\x85", " ", "​", "\r", "\t"):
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
        self.write_lines([entry_line("2026-11-28 10:00", "c\x1bd", "t\x1b[2Jx‮y")])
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
        for error in (subprocess.TimeoutExpired("git", 3), OSError("boom"), ValueError("bad"), RuntimeError("x")):
            with self.subTest(error=type(error).__name__):
                with mock.patch.object(history.subprocess, "run", side_effect=error):
                    self.assertEqual(history.git_commit(self.folder), "")

    def test_git_is_run_hardened_without_a_shell(self):
        calls = []
        real_run = subprocess.run

        def spy(args, **kw):
            calls.append((args, kw))
            return real_run(args, **kw)

        with mock.patch.object(history.subprocess, "run", spy):
            history.git_commit(self.folder)
        self.assertGreaterEqual(len(calls), 3)
        for args, kw in calls:
            self.assertIsInstance(args, list)
            self.assertEqual(args[0], "git")
            joined = " ".join(args)
            self.assertIn("-c core.fsmonitor=false", joined)
            self.assertIn("--no-optional-locks", args)
            self.assertIn("--no-pager", args)
            self.assertFalse(kw.get("shell", False))
            self.assertEqual(kw["timeout"], 3)
            self.assertEqual(kw["stdin"], subprocess.DEVNULL)
            self.assertEqual(kw["stdout"], subprocess.PIPE)
            self.assertEqual(kw["stderr"], subprocess.DEVNULL)
            self.assertEqual(kw["env"]["GIT_TERMINAL_PROMPT"], "0")
        commands = [args[args.index("--no-optional-locks") + 1:] for args, _ in calls]
        self.assertIn(["rev-parse", "--short", "HEAD"], commands)
        self.assertTrue(any(c[:2] == ["log", "-1"] and "--format=%s" in c and "--no-show-signature" in c
                            for c in commands), commands)
        self.assertTrue(any(c[:3] == ["status", "--porcelain", "--untracked-files=no"] for c in commands), commands)

    def test_a_hostile_subject_is_sanitised_and_capped(self):
        self.commit("evil\x1b[31m red‮ rtl" + SEP + "sep\x85nel ls​ " + "w" * 300 + "\n\nbody\nmore")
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

    def test_a_subject_that_is_not_utf8_gives_nothing(self):
        self.git("-c", "i18n.commitEncoding=latin-1", "commit", "-q", "--allow-empty", "-F", "-",
                 data="caf\xe9 subject".encode("latin-1"))
        found = history.git_commit(self.folder)
        # git re-encodes to UTF-8 when it knows the encoding; a raw invalid byte must never come through
        self.assertTrue(found == "" or all(ch.isprintable() for ch in found), found)
        raw = self.root / "raw.txt"
        tree = self.git("rev-parse", "HEAD^{tree}")
        raw.write_bytes(b"tree " + tree.encode() + b"\nauthor t <t@e> 1700000000 +0000\n"
                        b"committer t <t@e> 1700000000 +0000\n\nbad \xff\xfe subject\n")
        self.git("update-ref", "HEAD", self.git("hash-object", "-t", "commit", "-w", str(raw)))
        self.assertEqual(history.git_commit(self.folder), "")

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
