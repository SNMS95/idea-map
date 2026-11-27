import os
import stat
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from ideamap_lib import safeio
from ideamap_lib.safeio import (
    UnsafeFileError,
    create_temp,
    open_regular,
    read_regular,
    read_regular_owned,
    write_atomically,
)
from tests.helpers import symlink_or_skip

VICTIM_BYTES = b"precious user data\n"


class SafeIoCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.victim = self.dir / "victim.txt"
        self.victim.write_bytes(VICTIM_BYTES)
        self.target = self.dir / "target"

    def names(self):
        return sorted(p.name for p in self.dir.iterdir())


class OpenRegularTests(SafeIoCase):
    def test_opens_a_regular_file(self):
        self.target.write_bytes(b"abc")
        self.assertEqual(read_regular(self.target, 10), b"abc")
        self.assertEqual(read_regular(self.target, 2), b"ab")

    def test_a_missing_file_is_an_ordinary_error_not_an_unsafe_one(self):
        with self.assertRaises(FileNotFoundError):
            open_regular(self.target, os.O_RDONLY)

    def test_creates_a_missing_file_when_asked_to(self):
        os.close(open_regular(self.target, os.O_WRONLY | os.O_CREAT))
        self.assertEqual(self.target.read_bytes(), b"")

    def test_refuses_symlinks_directories_and_dangling_links(self):
        symlink_or_skip(self.victim, self.target)
        with self.assertRaises(UnsafeFileError):
            open_regular(self.target, os.O_RDONLY)
        self.target.unlink()
        self.victim.unlink()
        symlink_or_skip(self.victim, self.target)  # dangling
        for flags in (os.O_RDONLY, os.O_WRONLY | os.O_CREAT | os.O_APPEND):
            with self.assertRaises(UnsafeFileError):
                open_regular(self.target, flags)
        self.assertFalse(self.victim.exists())  # O_CREAT did not create what the link points at
        self.target.unlink()
        self.target.mkdir()
        with self.assertRaises(UnsafeFileError):
            open_regular(self.target, os.O_RDONLY)

    @unittest.skipUnless(hasattr(os, "O_NOFOLLOW"), "needs O_NOFOLLOW")  # not safeio.NOFOLLOW: no self-skipping
    def test_a_link_swapped_in_after_the_lstat_is_still_refused(self):
        symlink_or_skip(self.victim, self.target)
        with mock.patch("os.lstat", return_value=os.stat(str(self.victim))):  # the "before" look saw a regular file
            with self.assertRaises(UnsafeFileError):
                open_regular(self.target, os.O_RDONLY)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_pipe_swapped_in_after_the_lstat_is_refused_without_blocking(self):
        os.mkfifo(str(self.target))
        outcome = []

        def attempt(flags):
            try:
                with mock.patch("os.lstat", return_value=os.stat(str(self.victim))):
                    os.close(open_regular(self.target, flags))
                outcome.append("opened")
            except UnsafeFileError:
                outcome.append("refused")

        for flags in (os.O_RDONLY, os.O_WRONLY | os.O_APPEND):  # nobody reads or writes the other end
            outcome.clear()
            worker = threading.Thread(target=attempt, args=(flags,), daemon=True)
            worker.start()
            worker.join(5)
            self.assertFalse(worker.is_alive(), "blocked on a named pipe")
            self.assertEqual(outcome, ["refused"])


class ReadRegularOwnedTests(SafeIoCase):
    def test_returns_the_bytes_and_the_owner_of_the_file_that_was_read(self):
        self.target.write_bytes(b"abc")
        data, owner = read_regular_owned(self.target, 10)
        self.assertEqual(data, b"abc")
        self.assertEqual(owner, os.stat(str(self.target)).st_uid)
        if hasattr(os, "getuid"):
            self.assertEqual(owner, os.getuid())
        self.assertEqual(read_regular_owned(self.target, 2)[0], b"ab")
        self.assertEqual(read_regular_owned(self.target, 0)[0], b"")

    def test_the_owner_comes_from_the_opened_descriptor_not_from_a_look_at_the_path(self):
        self.target.write_bytes(b"abc")
        real_fstat = os.fstat

        def fstat(fd):
            values = list(real_fstat(fd))
            values[stat.ST_UID] += 12345
            return os.stat_result(values)

        with mock.patch("os.fstat", fstat):  # open_regular's own check looks at the file type only, unchanged here
            self.assertEqual(read_regular_owned(self.target, 10), (b"abc", os.stat(str(self.target)).st_uid + 12345))

    def test_refuses_what_read_regular_refuses_and_raises_the_same_errors(self):
        with self.assertRaises(FileNotFoundError):
            read_regular_owned(self.target, 10)
        self.target.mkdir()
        with self.assertRaises(UnsafeFileError):
            read_regular_owned(self.target, 10)
        self.target.rmdir()
        symlink_or_skip(self.victim, self.target)
        with self.assertRaises(UnsafeFileError):
            read_regular_owned(self.target, 10)
        self.target.unlink()
        symlink_or_skip(self.dir / "not-there", self.target)  # dangling
        with self.assertRaises(UnsafeFileError):
            read_regular_owned(self.target, 10)

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs named pipes")
    def test_a_pipe_is_refused_without_blocking(self):
        os.mkfifo(str(self.target))
        outcome = []

        def attempt():
            try:
                read_regular_owned(self.target, 10)
                outcome.append("read")
            except UnsafeFileError:
                outcome.append("refused")

        worker = threading.Thread(target=attempt, daemon=True)
        worker.start()
        worker.join(5)
        self.assertFalse(worker.is_alive(), "blocked on a named pipe")
        self.assertEqual(outcome, ["refused"])

    def test_closes_the_descriptor(self):
        self.target.write_bytes(b"abc")
        opened = []
        real_open = os.open

        def tracking_open(*args, **kwargs):
            fd = real_open(*args, **kwargs)
            opened.append(fd)
            return fd

        with mock.patch("os.open", tracking_open):
            read_regular_owned(self.target, 10)
        self.assertEqual(len(opened), 1)
        with self.assertRaises(OSError):
            os.fstat(opened[0])


class CreateTempTests(SafeIoCase):
    def make(self, path=None, mode=0o600):
        fd, temp = create_temp(self.target if path is None else path, mode)
        self.addCleanup(lambda: os.path.lexists(temp) and os.unlink(temp))
        os.close(fd)
        return temp

    def test_the_name_is_hidden_random_not_markdown_and_next_to_the_target(self):
        names = {os.path.basename(self.make(self.dir / "o1.md")) for _ in range(5)}
        self.assertEqual(len(names), 5)
        for name in names:
            self.assertRegex(name, r"^\.o1\.md\.[0-9a-f]{16}\.tmp$")
        self.assertEqual({os.path.dirname(self.make(self.dir / "o1.md"))}, {str(self.dir)})
        self.assertRegex(os.path.basename(self.make(self.dir / ".ideamap-seen")), r"^\.ideamap-seen\.[0-9a-f]{16}\.tmp$")

    def test_a_target_without_a_folder_part_gets_a_temp_file_in_the_working_directory(self):
        previous = os.getcwd()
        self.addCleanup(os.chdir, previous)
        os.chdir(str(self.dir))
        temp = self.make("page.html")
        self.assertEqual(os.path.dirname(temp), "")
        self.assertRegex(temp, r"^\.page\.html\.[0-9a-f]{16}\.tmp$")
        self.assertTrue((self.dir / temp).is_file())

    def test_the_file_is_new_empty_and_private_by_default(self):
        temp = self.make()
        self.assertEqual(os.stat(temp).st_size, 0)
        self.assertEqual(stat.S_IMODE(os.stat(temp).st_mode) & 0o077, 0)
        self.assertFalse(self.target.exists())  # only the temporary file exists

    def test_a_planted_symlink_at_the_chosen_name_is_skipped(self):
        planted = self.dir / (".target.%s.tmp" % ("00" * 8))
        symlink_or_skip(self.victim, planted)
        with mock.patch("os.urandom", side_effect=[b"\x00" * 8, b"\x01" * 8]):
            temp = self.make()
        self.assertTrue(temp.endswith("0101010101010101.tmp"))
        self.assertEqual(self.victim.read_bytes(), VICTIM_BYTES)


class WriteAtomicallyTests(SafeIoCase):
    def test_writes_the_data_and_leaves_no_temporary_file(self):
        write_atomically(self.target, b"123")
        self.assertEqual(self.target.read_bytes(), b"123")
        self.assertEqual(self.names(), ["target", "victim.txt"])
        write_atomically(self.target, b"4")
        self.assertEqual(self.target.read_bytes(), b"4")
        self.assertEqual(self.names(), ["target", "victim.txt"])

    def test_the_file_is_private(self):
        write_atomically(self.target, b"1")
        self.assertEqual(self.target.stat().st_mode & 0o077, 0)

    def test_replaces_a_symlink_itself_and_not_what_it_points_to(self):
        symlink_or_skip(self.victim, self.target)
        write_atomically(self.target, b"123")
        self.assertEqual(self.victim.read_bytes(), VICTIM_BYTES)
        self.assertFalse(self.target.is_symlink())
        self.assertEqual(self.target.read_bytes(), b"123")

    def test_a_planted_name_for_the_temporary_file_is_never_written_through(self):
        planted = self.dir / (".target.%s.tmp" % ("00" * 8))
        symlink_or_skip(self.victim, planted)
        with mock.patch("os.urandom", side_effect=[b"\x00" * 8, b"\x01" * 8]):  # the first name is the planted one
            write_atomically(self.target, b"123")
        self.assertEqual(self.victim.read_bytes(), VICTIM_BYTES)
        self.assertTrue(planted.is_symlink())
        self.assertEqual(self.target.read_bytes(), b"123")

    def test_gives_up_when_every_temporary_name_is_taken(self):
        (self.dir / (".target.%s.tmp" % ("00" * 8))).write_bytes(b"")
        with mock.patch("os.urandom", return_value=b"\x00" * 8):
            with self.assertRaises(OSError) as caught:
                write_atomically(self.target, b"123")
        self.assertNotIsInstance(caught.exception, FileExistsError)  # callers read that as "the target name is taken"
        self.assertFalse(self.target.exists())

    def test_the_mode_argument_goes_through_the_umask(self):
        for umask, mode, expected in ((0o022, 0o666, 0o644), (0o027, 0o666, 0o640), (0o022, 0o600, 0o600)):
            with self.subTest(umask=oct(umask), mode=oct(mode)):
                self.addCleanup(os.umask, os.umask(umask))
                write_atomically(self.target, b"1", mode)
                self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), expected)
                self.target.unlink()

    def test_removes_the_temporary_file_when_the_rename_fails(self):
        with mock.patch("os.replace", side_effect=OSError("boom")):
            with self.assertRaises(OSError):
                write_atomically(self.target, b"123")
        self.assertEqual(self.names(), ["victim.txt"])

    def test_a_directory_in_the_way_fails_cleanly(self):
        self.target.mkdir()
        with self.assertRaises(OSError):
            write_atomically(self.target, b"123")
        self.assertEqual(self.names(), ["target", "victim.txt"])


if __name__ == "__main__":
    unittest.main()
