import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, List, Optional
from unittest import mock

import tests
from ideamap_lib import state
from tests.helpers import symlink_or_skip

APP = Path(__file__).resolve().parent.parent / "skills" / "ideamap" / "app"
HEX64 = "0123456789abcdef" * 4
OTHER_HEX64 = "fedcba9876543210" * 4
DAY = 86400


@contextmanager
def chdir(path: Path) -> Iterator[None]:
    old = os.getcwd()
    os.chdir(str(path))
    try:
        yield
    finally:
        os.chdir(old)


def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


class StateCase(unittest.TestCase):
    """A state folder of this test's own (a path that does not exist yet) and a brainstorm folder."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.state = self.root / "state"
        self.folder = self.root / "brainstorm"
        self.folder.mkdir()
        patcher = mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": str(self.state)})
        patcher.start()
        self.addCleanup(patcher.stop)
        for name in ("CLAUDE_CODE_SESSION_ID", "XDG_STATE_HOME"):
            os.environ.pop(name, None)  # restored by patch.dict

    def focus_path(self, folder: Optional[Path] = None) -> Path:
        return self.state / "focus" / (state.folder_key(folder or self.folder) + ".json")

    def session_path(self, sid: Optional[str]) -> Path:
        return self.state / "sessions" / (sha(sid or "nosession") + ".json")

    def put(self, path: Path, data: bytes) -> None:
        """Write a file straight into the state folder, as somebody else could."""
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def focus_payload(self, **fields) -> bytes:
        data = {"folder": os.path.realpath(str(self.folder)), "id": "idea", "set_at": 1700000000.5}
        data.update(fields)
        return json.dumps(data).encode("utf-8")

    def victim(self, text: str = "precious") -> Path:
        path = self.root / "victim.txt"
        path.write_text(text, encoding="utf-8")
        return path


class PrivateStateDirTests(unittest.TestCase):
    def test_the_test_process_has_a_private_state_dir_of_its_own(self):
        value = os.environ["IDEAMAP_STATE_DIR"]
        self.assertEqual(value, tests._STATE_DIR)
        self.assertTrue(os.path.isabs(value))
        self.assertFalse(value.startswith(os.path.expanduser("~/.local")))


class StateDirTests(StateCase):
    def test_state_dir_is_none_until_created_and_reads_never_create_it(self):
        self.assertIsNone(state.state_dir())
        self.assertIsNone(state.read_focus(self.folder))
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        state.prune_sessions()
        self.assertTrue(state.clear_focus(self.folder))
        self.assertFalse(self.state.exists())
        self.assertEqual(state.state_dir(create=True), self.state)
        self.assertTrue(self.state.is_dir())
        self.assertEqual(state.state_dir(), self.state)

    def test_state_dir_and_files_are_private(self):
        if os.name == "nt":
            self.skipTest("POSIX modes only")
        self.assertTrue(state.write_focus(self.folder, "idea"))
        self.assertTrue(state.write_session("abc", {"first_seen": 1.0, "told": {}}))
        self.assertEqual(stat.S_IMODE(os.stat(str(self.state)).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(str(self.state / "focus")).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(str(self.state / "sessions")).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(str(self.focus_path())).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(str(self.session_path("abc"))).st_mode), 0o600)

    def test_a_directory_that_exists_already_is_used_as_it_is_and_never_chmodded(self):
        if os.name == "nt":
            self.skipTest("POSIX modes only")
        self.state.mkdir()
        os.chmod(str(self.state), 0o755)
        self.assertEqual(state.state_dir(), self.state)
        self.assertEqual(state.state_dir(create=True), self.state)
        self.assertTrue(state.write_focus(self.folder, "idea"))
        self.assertEqual(stat.S_IMODE(os.stat(str(self.state)).st_mode), 0o755)

    def test_the_base_comes_from_the_environment_in_a_fixed_order(self):
        home = self.root / "home"
        xdg = self.root / "xdg"
        explicit = self.root / "explicit"
        env = {"HOME": str(home), "USERPROFILE": str(home), "XDG_STATE_HOME": str(xdg), "IDEAMAP_STATE_DIR": str(explicit)}
        with mock.patch.dict(os.environ, env):
            self.assertEqual(state.state_dir(create=True), explicit)
            # a relative IDEAMAP_STATE_DIR (or an empty one) is ignored
            for bad in ("relative/dir", ""):
                with mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": bad}):
                    self.assertEqual(state.state_dir(create=True), xdg / "ideamap")
            with mock.patch.dict(os.environ, {"IDEAMAP_STATE_DIR": "relative", "XDG_STATE_HOME": "also/relative"}):
                if os.name != "nt":
                    self.assertEqual(state.state_dir(create=True), home / ".local" / "state" / "ideamap")
            os.environ.pop("IDEAMAP_STATE_DIR")
            self.assertEqual(state.state_dir(), xdg / "ideamap")

    def test_the_default_base_is_in_the_home_folder(self):
        if os.name == "nt":
            self.skipTest("the default base on Windows is %LOCALAPPDATA%")
        home = self.root / "home"
        with mock.patch.dict(os.environ, {"HOME": str(home)}):
            os.environ.pop("IDEAMAP_STATE_DIR")
            os.environ.pop("XDG_STATE_HOME", None)
            self.assertIsNone(state.state_dir())
            self.assertEqual(state.state_dir(create=True), home / ".local" / "state" / "ideamap")
            self.assertTrue(state.write_focus(self.folder, "idea"))
            self.assertEqual(state.read_focus(self.folder)["id"], "idea")

    def test_a_symlinked_state_dir_means_unavailable_and_writes_nothing_through_it(self):
        target = self.root / "elsewhere"
        target.mkdir()
        symlink_or_skip(target, self.state)
        self.assertIsNone(state.state_dir())
        self.assertIsNone(state.state_dir(create=True))
        self.assertFalse(state.write_focus(self.folder, "idea"))
        self.assertFalse(state.write_session("abc", {"first_seen": 1.0, "told": {}}))
        self.assertFalse(state.clear_focus(self.folder))
        self.assertIsNone(state.read_focus(self.folder))
        state.prune_sessions()
        self.assertEqual(os.listdir(str(target)), [])

    def test_a_planted_focus_file_behind_a_symlinked_state_dir_is_not_read(self):
        target = self.root / "elsewhere"
        (target / "focus").mkdir(parents=True)
        (target / "focus" / (state.folder_key(self.folder) + ".json")).write_bytes(self.focus_payload())
        symlink_or_skip(target, self.state)
        self.assertIsNone(state.read_focus(self.folder))

    def test_a_dangling_symlinked_state_dir_is_unavailable_and_creates_nothing(self):
        target = self.root / "not-there"
        symlink_or_skip(target, self.state)
        self.assertIsNone(state.state_dir(create=True))
        self.assertFalse(state.write_focus(self.folder, "idea"))
        self.assertFalse(target.exists())

    def test_a_state_path_that_is_a_file_means_unavailable(self):
        self.state.write_text("not a directory", encoding="utf-8")
        self.assertIsNone(state.state_dir())
        self.assertIsNone(state.state_dir(create=True))
        self.assertFalse(state.write_focus(self.folder, "idea"))
        self.assertFalse(state.clear_focus(self.folder))
        self.assertEqual(self.state.read_text(encoding="utf-8"), "not a directory")

    def test_a_state_dir_owned_by_somebody_else_means_unavailable(self):
        """Faked by making `os.getuid` (what `state` compares the owner of the folder with) answer another user."""
        if not hasattr(os, "getuid"):
            self.skipTest("no os.getuid on this platform")
        self.assertTrue(state.write_focus(self.folder, "idea"))
        self.assertTrue(state.write_session("abc", {"first_seen": 1.0, "told": {}}))
        before = sorted(os.listdir(str(self.state / "focus")))
        with mock.patch("os.getuid", return_value=os.getuid() + 1):
            self.assertIsNone(state.state_dir())
            self.assertIsNone(state.state_dir(create=True))
            self.assertIsNone(state.read_focus(self.folder))
            self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
            self.assertFalse(state.write_focus(self.folder, "other"))
            self.assertFalse(state.write_session("abc", {"first_seen": 2.0, "told": {}}))
            self.assertFalse(state.clear_focus(self.folder))
            state.prune_sessions(max_age=-1)
        self.assertEqual(sorted(os.listdir(str(self.state / "focus"))), before)
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")
        self.assertEqual(state.read_session("abc")["first_seen"], 1.0)

    def test_a_subfolder_owned_by_somebody_else_is_unavailable_too(self):
        if not hasattr(os, "getuid"):
            self.skipTest("no os.getuid on this platform")
        self.assertTrue(state.write_focus(self.folder, "idea"))
        real_lstat = os.lstat
        foreign = os.getuid() + 1

        def lstat(path, *args, **kwargs):
            result = real_lstat(path, *args, **kwargs)
            if os.fspath(path).endswith(os.sep + "focus"):
                values = list(result)
                values[stat.ST_UID] = foreign
                return os.stat_result(values)
            return result

        with mock.patch("os.lstat", lstat):
            self.assertIsNone(state.read_focus(self.folder))
            self.assertFalse(state.write_focus(self.folder, "other"))
            self.assertFalse(state.clear_focus(self.folder))
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")

    def test_a_symlinked_or_plain_file_focus_subfolder_is_unavailable_for_the_focus_only(self):
        target = self.root / "target"
        target.mkdir()
        self.state.mkdir()
        link = self.state / "focus"
        symlink_or_skip(target, link)
        self.assertFalse(state.write_focus(self.folder, "idea"))
        self.assertIsNone(state.read_focus(self.folder))
        self.assertFalse(state.clear_focus(self.folder))
        self.assertEqual(os.listdir(str(target)), [])
        self.assertTrue(state.write_session("abc", {"first_seen": 1.0, "told": {}}))  # sessions are separate
        link.unlink()
        link.write_text("a file", encoding="utf-8")
        self.assertFalse(state.write_focus(self.folder, "idea"))
        self.assertIsNone(state.read_focus(self.folder))
        self.assertFalse(state.clear_focus(self.folder))
        self.assertEqual(link.read_text(encoding="utf-8"), "a file")

    def test_a_symlinked_or_plain_file_sessions_subfolder_is_unavailable_for_sessions_only(self):
        target = self.root / "target"
        target.mkdir()
        self.state.mkdir()
        link = self.state / "sessions"
        symlink_or_skip(target, link)
        self.assertFalse(state.write_session("abc", {"first_seen": 1.0, "told": {}}))
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        state.prune_sessions(max_age=-1)
        self.assertEqual(os.listdir(str(target)), [])
        self.assertTrue(state.write_focus(self.folder, "idea"))  # the focus is separate
        link.unlink()
        link.write_text("a file", encoding="utf-8")
        self.assertFalse(state.write_session("abc", {"first_seen": 1.0, "told": {}}))
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        state.prune_sessions(max_age=-1)
        self.assertEqual(link.read_text(encoding="utf-8"), "a file")


class FolderKeyTests(StateCase):
    def test_two_spellings_of_one_folder_share_a_key(self):
        (self.root / "x").mkdir()
        link = self.root / "link-to-x"
        symlink_or_skip(self.root / "x", link)
        with chdir(self.root):
            keys = {
                state.folder_key(Path("x")),
                state.folder_key(Path("./x/")),
                state.folder_key(Path("x/../x")),
                state.folder_key(Path(self.root / "x")),
                state.folder_key(Path(os.path.abspath("x"))),
                state.folder_key(Path("link-to-x")),
                state.folder_key(link),
                state.folder_key(str(self.root / "x") + os.sep),
            }
        self.assertEqual(len(keys), 1, keys)
        (key,) = keys
        self.assertTrue(re.match(r"^[0-9a-f]{64}\Z", key))
        self.assertEqual(key, sha(os.path.realpath(str(self.root / "x"))))

    def test_other_folders_have_other_keys_even_when_they_do_not_exist(self):
        keys = {state.folder_key(self.root / name) for name in ("a", "b", "c/d")}
        self.assertEqual(len(keys), 3)
        self.assertEqual(state.folder_key(self.root / "a"), state.folder_key(self.root / "a"))

    def test_a_path_with_undecodable_bytes_still_has_a_key(self):
        odd = Path(str(self.root) + os.sep + "b\udc80d")
        self.assertRegex(state.folder_key(odd), r"^[0-9a-f]{64}\Z")


class FocusFileTests(StateCase):
    def test_focus_round_trip_clear_and_idempotent_clear(self):
        self.assertIsNone(state.read_focus(self.folder))
        before = time.time()
        self.assertTrue(state.write_focus(self.folder, "ensemble"))
        focus = state.read_focus(self.folder)
        self.assertEqual(set(focus), {"id", "set_at"})
        self.assertEqual(focus["id"], "ensemble")
        self.assertIsInstance(focus["set_at"], float)
        self.assertTrue(before - 1 <= focus["set_at"] <= time.time() + 1)

        self.assertTrue(state.write_focus(self.folder, "calibration"))
        self.assertEqual(state.read_focus(self.folder)["id"], "calibration")
        self.assertEqual(os.listdir(str(self.state / "focus")), [self.focus_path().name])  # no temp file left

        self.assertTrue(state.clear_focus(self.folder))
        self.assertIsNone(state.read_focus(self.folder))
        self.assertFalse(self.focus_path().exists())
        self.assertTrue(state.clear_focus(self.folder))  # idempotent
        self.assertTrue(state.state_dir() is not None)

    def test_the_file_is_compact_json_with_the_folder_the_id_and_the_time(self):
        self.assertTrue(state.write_focus(self.folder, "idea"))
        raw = self.focus_path().read_bytes()
        self.assertLessEqual(len(raw), 4096)
        self.assertNotIn(b" ", raw)
        data = json.loads(raw.decode("utf-8"))
        self.assertEqual(set(data), {"folder", "id", "set_at"})
        self.assertEqual(data["folder"], os.path.realpath(str(self.folder)))
        self.assertEqual(data["id"], "idea")

    def test_the_focus_of_one_folder_is_not_the_focus_of_another(self):
        other = self.root / "other"
        other.mkdir()
        self.assertTrue(state.write_focus(self.folder, "mine"))
        self.assertIsNone(state.read_focus(other))
        self.assertTrue(state.write_focus(other, "theirs"))
        self.assertEqual(state.read_focus(self.folder)["id"], "mine")
        self.assertEqual(state.read_focus(other)["id"], "theirs")
        self.assertTrue(state.clear_focus(other))
        self.assertEqual(state.read_focus(self.folder)["id"], "mine")
        # a file copied to the name of another folder is not believed (its stored folder differs)
        self.put(self.focus_path(other), self.focus_path().read_bytes())
        self.assertIsNone(state.read_focus(other))

    def test_the_focus_is_found_through_any_spelling_of_the_folder(self):
        link = self.root / "link"
        symlink_or_skip(self.folder, link)
        self.assertTrue(state.write_focus(link, "idea"))
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")
        with chdir(self.root):
            self.assertEqual(state.read_focus(Path("./brainstorm/"))["id"], "idea")

    def test_ids_that_are_not_slugs_are_a_programming_error(self):
        for bad in ("../x", "", "A", "a b", "a" * 65, "a\n", "x/y", "caf\u00e9", None, 7, b"abc"):
            with self.subTest(id=bad):
                with self.assertRaises(ValueError):
                    state.write_focus(self.folder, bad)
        self.assertFalse(self.state.exists())
        self.assertTrue(state.write_focus(self.folder, "a" * 64))
        self.assertEqual(state.read_focus(self.folder)["id"], "a" * 64)

    def test_invalid_focus_files_are_ignored(self):
        path = self.focus_path()
        self.put(path, self.focus_payload())
        self.assertEqual(state.read_focus(self.folder), {"id": "idea", "set_at": 1700000000.5})  # control
        pad = b" " * 4096
        big = self.focus_payload()
        exact = big + b" " * (4096 - len(big))
        cases = {
            "garbage": b"not json at all",
            "empty": b"",
            "undecodable": b"\xff\xfe\x00{",
            "latin-1 text": b'{"folder":"\xe9"}',
            "huge file": big + pad,
            "huge but valid json": big + b" " * 5000,
            "one byte over the limit": exact + b" ",
            "array": b"[]",
            "string": b'"idea"',
            "null": b"null",
            "number": b"7",
            "deeply nested": b"[" * 2040 + b"]" * 2040,
            "deeply nested object": b'{"a":' * 600 + b"1" + b"}" * 600,
            "id with a path": self.focus_payload(id="../x"),
            "id of 65 characters": self.focus_payload(id="a" * 65),
            "id upper case": self.focus_payload(id="Idea"),
            "id with a newline": self.focus_payload(id="idea\n"),
            "id with a space": self.focus_payload(id="a b"),
            "id empty": self.focus_payload(id=""),
            "id not a string": self.focus_payload(id=7),
            "id null": self.focus_payload(id=None),
            "id a list": self.focus_payload(id=["idea"]),
            "id non-ascii": self.focus_payload(id="caf\u00e9"),
            "no id": json.dumps({"folder": os.path.realpath(str(self.folder)), "set_at": 1.5}).encode("utf-8"),
            "folder mismatch": self.focus_payload(folder="/somewhere/else"),
            "folder not a string": self.focus_payload(folder=7),
            "folder null": self.focus_payload(folder=None),
            "folder relative": self.focus_payload(folder="brainstorm"),
            "no folder": json.dumps({"id": "idea", "set_at": 1.5}).encode("utf-8"),
            "set_at true": self.focus_payload(set_at=True),
            "set_at false": self.focus_payload(set_at=False),
            "set_at a string": self.focus_payload(set_at="1700000000"),
            "set_at null": self.focus_payload(set_at=None),
            "set_at a list": self.focus_payload(set_at=[1]),
            "no set_at": json.dumps({"folder": os.path.realpath(str(self.folder)), "id": "idea"}).encode("utf-8"),
            "set_at NaN": self.focus_payload().replace(b"1700000000.5", b"NaN"),
            "set_at Infinity": self.focus_payload().replace(b"1700000000.5", b"Infinity"),
            "set_at -Infinity": self.focus_payload().replace(b"1700000000.5", b"-Infinity"),
            "set_at overflows a float": self.focus_payload().replace(b"1700000000.5", b"1e999"),
            "set_at a huge integer": self.focus_payload().replace(b"1700000000.5", b"9" * 3000),
        }
        for name, content in cases.items():
            with self.subTest(case=name):
                path.write_bytes(content)
                self.assertIsNone(state.read_focus(self.folder))
        # the limit itself is fine, and so are extra keys, an integer time and a 64-character id
        path.write_bytes(exact)
        self.assertEqual(len(exact), 4096)
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")
        path.write_bytes(self.focus_payload(extra=[1, 2], id="a" * 64, set_at=5))
        self.assertEqual(state.read_focus(self.folder), {"id": "a" * 64, "set_at": 5.0})
        self.assertIsInstance(state.read_focus(self.folder)["set_at"], float)

    def test_a_symlink_at_the_focus_file_is_not_read(self):
        victim = self.victim(self.focus_payload().decode("utf-8"))
        self.put(self.focus_path(), b"")
        self.focus_path().unlink()
        symlink_or_skip(victim, self.focus_path())
        self.assertIsNone(state.read_focus(self.folder))

    def test_planted_symlink_at_the_focus_file_is_replaced_not_followed(self):
        victim = self.victim()
        self.put(self.focus_path(), b"")
        self.focus_path().unlink()
        symlink_or_skip(victim, self.focus_path())
        self.assertTrue(state.write_focus(self.folder, "idea"))
        self.assertFalse(self.focus_path().is_symlink())
        self.assertTrue(self.focus_path().is_file())
        self.assertEqual(victim.read_text(encoding="utf-8"), "precious")
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")
        self.assertEqual(os.listdir(str(self.state / "focus")), [self.focus_path().name])

    def test_a_dangling_symlink_at_the_focus_file_creates_nothing_at_its_target(self):
        target = self.root / "not-there.txt"
        self.put(self.focus_path(), b"")
        self.focus_path().unlink()
        symlink_or_skip(target, self.focus_path())
        self.assertIsNone(state.read_focus(self.folder))
        self.assertTrue(state.write_focus(self.folder, "idea"))
        self.assertFalse(target.exists())
        self.assertFalse(self.focus_path().is_symlink())

    def test_clearing_over_a_planted_symlink_removes_the_link_only(self):
        victim = self.victim()
        self.put(self.focus_path(), b"")
        self.focus_path().unlink()
        symlink_or_skip(victim, self.focus_path())
        self.assertTrue(state.clear_focus(self.folder))
        self.assertFalse(os.path.lexists(str(self.focus_path())))
        self.assertEqual(victim.read_text(encoding="utf-8"), "precious")

    def test_a_directory_at_the_focus_file_is_never_followed_and_cannot_be_replaced(self):
        self.focus_path().mkdir(parents=True)
        (self.focus_path() / "keep").write_text("x", encoding="utf-8")
        self.assertIsNone(state.read_focus(self.folder))
        self.assertFalse(state.write_focus(self.folder, "idea"))
        self.assertFalse(state.clear_focus(self.folder))
        self.assertEqual(os.listdir(str(self.focus_path())), ["keep"])
        self.assertEqual(os.listdir(str(self.state / "focus")), [self.focus_path().name])  # no temp file left

    def test_a_named_pipe_at_the_focus_file_returns_promptly_with_no_focus(self):
        if not hasattr(os, "mkfifo"):
            self.skipTest("no named pipes here")
        (self.state / "focus").mkdir(parents=True)
        os.mkfifo(str(self.focus_path()))
        self.assertIsNone(state.read_focus(self.folder))
        self.assertTrue(state.write_focus(self.folder, "idea"))  # the pipe is replaced by a file
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")

    def test_a_failing_write_returns_false_and_leaves_nothing_behind(self):
        with mock.patch("ideamap_lib.state.safeio.write_atomically", side_effect=PermissionError("no")):
            self.assertFalse(state.write_focus(self.folder, "idea"))
        self.assertIsNone(state.read_focus(self.folder))

    def test_a_failing_unlink_returns_false(self):
        self.assertTrue(state.write_focus(self.folder, "idea"))
        with mock.patch("os.unlink", side_effect=PermissionError("no")):
            self.assertFalse(state.clear_focus(self.folder))
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")

    def test_a_path_too_long_for_the_file_limit_cannot_be_stored(self):
        long_path = "/" + "\u00e9" * 900  # six bytes each as JSON escapes: more than 4096 bytes
        with mock.patch("ideamap_lib.state._resolve", return_value=long_path):
            self.assertFalse(state.write_focus(self.folder, "idea"))
        self.assertEqual(os.listdir(str(self.state / "focus")) if (self.state / "focus").exists() else [], [])
        self.assertIsNone(state.read_focus(self.folder))

    def test_a_read_failure_other_than_a_missing_file_is_no_focus(self):
        self.assertTrue(state.write_focus(self.folder, "idea"))
        with mock.patch("ideamap_lib.state.safeio.read_regular", side_effect=PermissionError("no")):
            self.assertIsNone(state.read_focus(self.folder))
        self.assertTrue(state.write_session("abc", {"first_seen": 1.0, "told": {}}))
        with mock.patch("ideamap_lib.state.json.loads", side_effect=RecursionError("deep")):
            self.assertIsNone(state.read_focus(self.folder))
            self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")


class HostileArgumentTests(StateCase):
    def test_a_folder_or_session_id_that_cannot_be_encoded_or_resolved_never_raises(self):
        self.assertTrue(state.write_focus(self.folder, "idea"))  # the state folder exists, so every step is reached
        lone_surrogate = Path("/x/\ud800y")  # cannot be encoded: no key
        self.assertFalse(state.write_focus(lone_surrogate, "idea"))
        self.assertIsNone(state.read_focus(lone_surrogate))
        self.assertIn(state.clear_focus(lone_surrogate), (True, False))
        # a NUL byte is refused by some Python versions (no key) and tolerated by others (a key of its own)
        with_nul = Path("/x/a\x00b")
        self.assertIn(state.write_focus(with_nul, "idea"), (True, False))
        state.read_focus(with_nul)  # does not raise
        self.assertIn(state.clear_focus(with_nul), (True, False))
        self.assertFalse(state.write_session("a\ud800", {}))
        self.assertEqual(state.read_session("a\ud800"), {"first_seen": None, "told": {}})
        self.assertEqual(state.read_focus(self.folder)["id"], "idea")


class SessionIdTests(StateCase):
    def test_session_id_validation(self):
        valid = ["abc", "a", "A-b_c-123", "x" * 100, "0f8fad5b-d9cb-469f-a165-70867728950e"]
        invalid = ["../x", "", "x" * 101, "a b", "a\n", "abc\n", " abc", "a/b", "a.b", "caf\u00e9", "\u200babc", "a\tb"]
        for value in valid:
            with self.subTest(valid=value):
                with mock.patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": value}):
                    self.assertEqual(state.session_id(), value)
        for value in invalid:
            with self.subTest(invalid=value):
                with mock.patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": value}):
                    self.assertIsNone(state.session_id())
        self.assertIsNone(state.session_id())  # not set


class SessionFileTests(StateCase):
    def test_session_files_round_trip(self):
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        data = {"first_seen": 1700000000.25, "told": {HEX64: "ensemble", OTHER_HEX64: "root"}}
        self.assertTrue(state.write_session("abc", data))
        self.assertEqual(state.read_session("abc"), data)
        self.assertEqual(state.read_session("other"), {"first_seen": None, "told": {}})
        self.assertTrue(self.session_path("abc").is_file())
        self.assertEqual(os.listdir(str(self.state / "sessions")), [self.session_path("abc").name])
        self.assertTrue(state.write_session("abc", {"first_seen": None, "told": {}}))
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        self.assertTrue(state.write_session("abc", {"first_seen": 0.0, "told": {}}))
        self.assertEqual(state.read_session("abc"), {"first_seen": 0.0, "told": {}})

    def test_a_missing_session_id_uses_one_shared_record(self):
        self.assertTrue(state.write_session(None, {"first_seen": 3.0, "told": {HEX64: "idea"}}))
        self.assertTrue(self.session_path(None).is_file())
        self.assertEqual(state.read_session(None), {"first_seen": 3.0, "told": {HEX64: "idea"}})
        self.assertEqual(state.read_session(""), state.read_session(None))
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})

    def test_the_stored_object_is_rebuilt_from_validated_fields_only(self):
        data = {
            "first_seen": 5,
            "extra": {"x": 1},
            "told": {
                HEX64: "ok",
                "A" * 64: "upper-case-key",
                "0" * 63: "short-key",
                "g" * 64: "not-hex",
                OTHER_HEX64: "../x",
                "1" * 64: "a" * 65,
                "2" * 64: 7,
                "3" * 64: None,
                "4" * 64: "Idea",
                "5" * 64: "",
                7: "int-key",
            },
        }
        self.assertTrue(state.write_session("abc", data))
        stored = json.loads(self.session_path("abc").read_text(encoding="utf-8"))
        self.assertEqual(stored, {"first_seen": 5.0, "told": {HEX64: "ok"}})
        self.assertEqual(state.read_session("abc"), {"first_seen": 5.0, "told": {HEX64: "ok"}})
        for bad in (True, "5", float("nan"), float("inf"), [1], None, 10 ** 400):
            with self.subTest(first_seen=bad):
                self.assertTrue(state.write_session("abc", {"first_seen": bad, "told": {}}))
                self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        self.assertTrue(state.write_session("abc", {"told": []}))
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        self.assertTrue(state.write_session("abc", {}))
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})

    def test_only_the_most_recent_entries_of_a_long_told_list_are_kept_and_the_file_stays_readable(self):
        keys = [("%064x" % i) for i in range(state.MAX_TOLD + 20)]
        told = {key: "idea-" + "x" * 50 for key in keys}
        self.assertTrue(state.write_session("abc", {"first_seen": 1.0, "told": told}))
        self.assertLessEqual(len(self.session_path("abc").read_bytes()), 4096)
        got = state.read_session("abc")
        self.assertEqual(got["first_seen"], 1.0)
        self.assertEqual(list(got["told"]), keys[-state.MAX_TOLD:])

    def test_invalid_session_files_give_the_defaults(self):
        path = self.session_path("abc")
        good = {"first_seen": 12.5, "told": {HEX64: "idea"}}
        self.put(path, json.dumps(good).encode("utf-8"))
        self.assertEqual(state.read_session("abc"), good)  # control
        defaults = {"first_seen": None, "told": {}}
        for name, content in {
            "garbage": b"nope",
            "empty": b"",
            "undecodable": b"\xff\xfe{",
            "array": b"[]",
            "null": b"null",
            "huge": json.dumps(good).encode("utf-8") + b" " * 5000,
            "deeply nested": b"[" * 2040 + b"]" * 2040,
        }.items():
            with self.subTest(case=name):
                path.write_bytes(content)
                self.assertEqual(state.read_session("abc"), defaults)
        for name, content, expected in (
            ("told not a dict", {"first_seen": 2, "told": [HEX64]}, {"first_seen": 2.0, "told": {}}),
            ("first_seen a bool", {"first_seen": True, "told": {HEX64: "idea"}}, {"first_seen": None, "told": {HEX64: "idea"}}),
            ("first_seen a string", {"first_seen": "1", "told": {}}, defaults),
            ("junk entries dropped", {"first_seen": 1, "told": {HEX64: "ok", "short": "x", OTHER_HEX64: "../x", "1" * 64: 3}},
             {"first_seen": 1.0, "told": {HEX64: "ok"}}),
            ("no fields", {}, defaults),
        ):
            with self.subTest(case=name):
                path.write_bytes(json.dumps(content).encode("utf-8"))
                self.assertEqual(state.read_session("abc"), expected)
        for literal in (b"NaN", b"Infinity", b"-Infinity", b"1e999"):
            with self.subTest(first_seen=literal):
                path.write_bytes(b'{"first_seen":' + literal + b',"told":{}}')
                self.assertEqual(state.read_session("abc"), defaults)

    def test_a_planted_symlink_at_a_session_file_is_not_read_and_is_replaced(self):
        victim = self.victim(json.dumps({"first_seen": 9, "told": {HEX64: "idea"}}))
        self.put(self.session_path("abc"), b"")
        self.session_path("abc").unlink()
        symlink_or_skip(victim, self.session_path("abc"))
        self.assertEqual(state.read_session("abc"), {"first_seen": None, "told": {}})
        self.assertTrue(state.write_session("abc", {"first_seen": 1.0, "told": {}}))
        self.assertFalse(self.session_path("abc").is_symlink())
        self.assertEqual(json.loads(victim.read_text(encoding="utf-8"))["first_seen"], 9)
        self.assertEqual(state.read_session("abc")["first_seen"], 1.0)

    def test_a_failing_session_write_returns_false(self):
        with mock.patch("ideamap_lib.state.safeio.write_atomically", side_effect=OSError("full")):
            self.assertFalse(state.write_session("abc", {"first_seen": 1.0, "told": {}}))

    def test_session_files_are_named_by_the_hash_of_the_id(self):
        self.assertTrue(state.write_session("../x", {"first_seen": 1.0, "told": {}}))  # never used as a name
        self.assertEqual(os.listdir(str(self.state / "sessions")), [sha("../x") + ".json"])


class PruneSessionsTests(StateCase):
    def make_sessions(self, count: int, age_days: float) -> List[Path]:
        (self.state / "sessions").mkdir(parents=True, exist_ok=True)
        paths = []
        for i in range(count):
            path = self.state / "sessions" / ("%s-%d-%d.json" % (int(age_days * 10), count, i))
            path.write_text("{}", encoding="utf-8")
            stamp = time.time() - age_days * DAY
            os.utime(str(path), (stamp, stamp))
            paths.append(path)
        return paths

    def test_old_files_are_removed_at_most_twenty_per_call_and_fresh_ones_are_kept(self):
        old = self.make_sessions(45, 30)
        fresh = self.make_sessions(3, 1)
        recent_enough = self.make_sessions(2, 13)
        remaining = lambda: sum(1 for p in old if p.exists())
        state.prune_sessions()
        self.assertEqual(remaining(), 25)
        state.prune_sessions()
        self.assertEqual(remaining(), 5)
        state.prune_sessions()
        self.assertEqual(remaining(), 0)
        state.prune_sessions()
        self.assertTrue(all(p.exists() for p in fresh + recent_enough))

    def test_the_age_and_the_bound_can_be_chosen(self):
        files = self.make_sessions(10, 5)
        state.prune_sessions(max_age=6 * DAY, max_unlinks=3)
        self.assertEqual(sum(p.exists() for p in files), 10)
        state.prune_sessions(max_age=4 * DAY, max_unlinks=3)
        self.assertEqual(sum(p.exists() for p in files), 7)
        state.prune_sessions(max_age=4 * DAY, max_unlinks=0)
        self.assertEqual(sum(p.exists() for p in files), 7)
        state.prune_sessions(max_age=4 * DAY, max_unlinks=100)
        self.assertEqual(sum(p.exists() for p in files), 0)

    def test_what_is_not_a_regular_file_is_never_removed_or_followed(self):
        victim = self.victim()
        old_stamp = time.time() - 60 * DAY
        os.utime(str(victim), (old_stamp, old_stamp))
        self.make_sessions(1, 1)
        sessions = self.state / "sessions"
        link = sessions / "link.json"
        symlink_or_skip(victim, link)
        if os.utime in os.supports_follow_symlinks:
            os.utime(str(link), (old_stamp, old_stamp), follow_symlinks=False)  # the link itself is old too
        subdir = sessions / "subdir"
        subdir.mkdir()
        (subdir / "inner.json").write_text("{}", encoding="utf-8")
        os.utime(str(subdir / "inner.json"), (old_stamp, old_stamp))
        os.utime(str(subdir), (old_stamp, old_stamp))
        dangling = sessions / "dangling.json"
        symlink_or_skip(self.root / "not-there", dangling)
        state.prune_sessions(max_age=1, max_unlinks=100)
        self.assertTrue(os.path.islink(str(link)))
        self.assertTrue(os.path.islink(str(dangling)))
        self.assertEqual(victim.read_text(encoding="utf-8"), "precious")
        self.assertTrue((subdir / "inner.json").exists())

    def test_nothing_happens_without_a_usable_sessions_folder(self):
        state.prune_sessions()  # no state folder at all
        self.assertFalse(self.state.exists())
        self.state.mkdir()
        state.prune_sessions()  # no sessions folder
        self.assertEqual(os.listdir(str(self.state)), [])
        target = self.root / "elsewhere"
        target.mkdir()
        old = target / "old.json"
        old.write_text("{}", encoding="utf-8")
        os.utime(str(old), (1, 1))
        symlink_or_skip(target, self.state / "sessions")
        state.prune_sessions(max_age=1)
        self.assertTrue(old.exists())

    def test_a_failing_unlink_or_listing_never_raises_and_the_bound_still_holds(self):
        files = self.make_sessions(5, 30)
        calls = []

        def failing(path, *args, **kwargs):
            calls.append(path)
            raise PermissionError("no")

        with mock.patch("os.unlink", failing):
            state.prune_sessions(max_unlinks=2)
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(p.exists() for p in files))
        with mock.patch("os.scandir", side_effect=PermissionError("no")):
            state.prune_sessions()
        self.assertTrue(all(p.exists() for p in files))


class ImportWeightTests(unittest.TestCase):
    def test_importing_state_pulls_in_none_of_the_heavy_modules(self):
        """`changes` runs on every prompt; state may add only the standard modules it names."""
        code = (
            "import sys; sys.path.insert(0, %r); import ideamap_lib.state; "
            "heavy = ['tempfile', 'argparse', 'http.server', 'socketserver', 'ideamap_lib.card', 'ideamap_lib.server', "
            "'ideamap_lib.lifecycle', 'ideamap_lib.share', 'subprocess', 'shutil']; "
            "print(' '.join(m for m in heavy if m in sys.modules))" % str(APP)
        )
        result = subprocess.run([sys.executable, "-I", "-c", code], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.decode().strip(), "")


if __name__ == "__main__":
    unittest.main()
