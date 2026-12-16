#!/usr/bin/env python3
"""ideamap: keep a live map of a brainstorm as one Markdown file per idea."""
import argparse
import os
import stat
import sys
import time
from pathlib import Path
from typing import List, Optional, TextIO, Tuple

from ideamap_lib.activity import format_changes, has_unread, printable_path, printable_text, read_pending
from ideamap_lib.nodes import BRAINSTORMS_DIR, ROOT_ID, SLUG_RE, NoRootError, Node, load_folder, render_outline


MAX_FOLDER_NAME_LEN = 64  # the hook skips folders with a longer name (the skill makes short ones, like the id limit)
MAX_ID_LEN = 64  # the longest idea id `context` accepts
MAX_WARNINGS = 10  # warnings one command prints about skipped files; the others are only counted
MAX_FOLDERS_REPORTED = 10  # folders named in one run of the hook; the others wait for the next prompts
MAX_FOLDERS_READ = 40  # folders whose log is read in one run (reading costs time even when nothing is printed)
MAX_RUN_CANDIDATES = 50000  # lines that look like entries that one run examines in all, over all folders
MAX_OUTPUT_CHARS = 9000  # what the change reports and the count line may bring one run to, after its focus lines
MORE_FOLDERS_RESERVE = 40  # room kept for the ``\u2026and N more folders`` line when deciding whether a report fits


class CliError(Exception):
    """A user-facing failure; main() prints it as ``error: <message>`` and exits 2."""


def print_warning(message: str) -> None:
    """One warning on stderr. It can hold a file name from the disk (stderr reaches Claude too), so it is
    escaped to one printable line, the way `printable_path` does it."""
    print("warning: " + printable_text(message), file=sys.stderr)


def print_warnings(messages: List[str]) -> None:
    """At most `MAX_WARNINGS` warnings, then one line that counts the rest."""
    for message in messages[:MAX_WARNINGS]:
        print_warning(message)
    if len(messages) > MAX_WARNINGS:
        print("warning: \u2026and %d more" % (len(messages) - MAX_WARNINGS), file=sys.stderr)


def current_focus_id(folder: Path) -> Optional[str]:
    """The idea this user has focused in `folder`, or None: none set, or the state is unavailable or invalid.

    The state is a nicety for the commands that use this: whatever goes wrong with it, they carry on without it.
    """
    from ideamap_lib import state  # imported here so `changes`, which runs on every prompt, starts fast

    try:
        focus = state.read_focus(folder)
    except Exception:  # read_focus does not raise; this keeps it that way for the commands
        return None
    return focus["id"] if focus else None


def cmd_outline(args: argparse.Namespace) -> int:
    """Print the idea tree. The skill sends Claude here when `context` fails, so the text from the files (titles,
    summaries, statuses) is escaped to printable characters, as the folder in an error is: one line per idea."""
    folder, nodes = load_brainstorm(args.folder)
    try:
        sys.stdout.write(render_outline(nodes, current_focus_id(folder), printable_text))
    except NoRootError:
        raise CliError("no root.md in %s" % printable_path(folder)) from None
    return 0


def load_brainstorm(folder_arg: str) -> Tuple[Path, List[Node]]:
    """The folder and its ideas, with the files that were skipped reported as warnings on stderr."""
    folder = Path(folder_arg)
    if not folder.is_dir():
        raise CliError("not a folder: %s" % printable_path(folder))
    nodes, warnings = load_folder(folder)
    print_warnings(warnings)
    return folder, nodes


def shown_on(stream: TextIO, text: str) -> str:
    """`text` as `stream` can show it: what its encoding cannot represent becomes an escape (``\\u6f22``).

    The result is what gets printed, so its length is what a size limit has to count. Without this, a
    terminal that cannot show every character (a pipe on Windows) would raise an error, or, with an
    error handler, would turn each character into six to ten.
    """
    encoding = getattr(stream, "encoding", None) or "utf-8"
    try:
        return text.encode(encoding, "backslashreplace").decode(encoding)
    except (LookupError, UnicodeError):
        return text.encode("ascii", "backslashreplace").decode("ascii")


def check_idea_id(text: str) -> None:
    """Raise `CliError` unless `text` can be an idea id: a slug of at most `MAX_ID_LEN` characters."""
    if len(text) > MAX_ID_LEN or not SLUG_RE.match(text):
        raise CliError("not an idea id (use a-z, 0-9 and '-', at most %d characters)" % MAX_ID_LEN)


def cmd_context(args: argparse.Namespace) -> int:
    """Print the branch card of one idea: its context, rebuilt from the files, as untrusted data.

    The id is checked before anything else and is the only argument ever echoed back in an error: the
    card itself is the only way idea text reaches the output, and it is sanitized and size-capped.
    """
    from ideamap_lib import card  # imported here so `changes`, which runs on every prompt, starts fast

    check_idea_id(args.id)
    folder, nodes = load_brainstorm(args.folder)
    stream = sys.stdout

    def printed_size(text: str) -> int:
        return len(shown_on(stream, text))

    try:
        # one less than the budget: print adds a newline, and the printed text stays within it
        text = card.render_card(nodes, args.id, folder, card.DEFAULT_BUDGET - 1, printed_size)
    except card.CardError as e:
        raise CliError(e) from None
    print(shown_on(stream, text))
    return 0


def cmd_lint(args: argparse.Namespace) -> int:
    """Print what is incomplete in a brainstorm, one line each; nothing when all is well. Always exits 0.

    Write-ups (``pages/<id>.html``) are checked where there are any. With an id only that idea is looked at, and then
    a missing write-up is reported too: that is how Claude checks the page it has just written.
    """
    from ideamap_lib import card, pages

    if args.id is not None:
        check_idea_id(args.id)
    folder, nodes = load_brainstorm(args.folder)
    if args.id is not None and not any(node.id == args.id for node in nodes):
        raise CliError("no such idea: %s" % args.id)
    try:
        lines = card.lint_lines(nodes, current_focus_id(folder))
    except NoRootError:
        raise CliError("no root.md in %s" % printable_path(folder)) from None
    if args.id is not None:
        lines = [line for line in lines if line.startswith("- %s: " % args.id)]
    for node in nodes:
        if args.id in (None, node.id):
            problems = pages.page_problems(folder, node)
            if args.id is not None or problems != [pages.NO_PAGE]:
                lines.extend("- %s: page: %s" % (node.id, problem) for problem in problems)
    for line in lines:
        print(line)
    return 0


def cmd_log(args: argparse.Namespace) -> int:
    """Append a dated entry to an idea's History (``<folder>/history/<id>.md``) and print the line written.

    The entry is the words joined by spaces, made one printable line of at most `history.MAX_ENTRY` characters; the
    line carries the time and the git commit (`history.git_commit`). This command is the only writer of history files.
    The id is checked (a slug, and an idea of the folder) before anything is written, so it is safe to print back.
    """
    from ideamap_lib import history  # imported here so `changes`, which runs on every prompt, starts fast

    check_idea_id(args.id)
    folder, nodes = load_brainstorm(args.folder)
    if not any(node.id == args.id for node in nodes):
        raise CliError("no such idea: %s" % args.id)
    try:
        line = history.append_entry(folder, args.id, " ".join(args.entry))
    except history.HistoryError as e:
        raise CliError(e) from None
    print(shown_on(sys.stdout, "logged %s: %s" % (args.id, line)))
    return 0


def cmd_focus(args: argparse.Namespace) -> int:
    """Show, set or clear this user's focus in a brainstorm (see `ideamap_lib.state`: it is kept outside the project).

    Without an id and without ``--clear`` the current focus id is printed (nothing when there is none).
    Setting checks the id (a slug) and that the idea exists, so the id is safe to print back; it then also
    marks this Claude session as told, so the prompt hook does not announce a change the session made itself.
    """
    from ideamap_lib import state

    if args.clear and args.id is not None:
        raise CliError("give an idea id or --clear, not both")
    if args.id is not None:
        check_idea_id(args.id)
    folder, nodes = load_brainstorm(args.folder)
    if not any(node.id == ROOT_ID for node in nodes):
        raise CliError("no root.md in %s" % printable_path(folder))
    if args.clear:
        if not state.clear_focus(folder):
            raise CliError(state.unavailable_message("cannot clear the focus"))
        print("focus cleared")
        return 0
    if args.id is None:
        focus = state.read_focus(folder)
        if focus:
            print(focus["id"])
        return 0
    if not any(node.id == args.id for node in nodes):
        raise CliError("no such idea: %s" % args.id)
    if not state.write_focus(folder, args.id):
        raise CliError(state.unavailable_message("cannot store the focus"))
    sid = state.session_id()
    if sid is not None:  # best effort: the focus itself is stored
        record = state.read_session(sid)
        key = state.folder_key(folder)
        record["told"].pop(key, None)  # re-added last: the newest entry is the one kept when the list is cut
        record["told"][key] = args.id
        state.write_session(sid, record)
    print("focus: %s" % args.id)
    return 0


def cmd_focus_reset(args: argparse.Namespace) -> int:
    """Make the next prompt of this session announce the focus again (run by a SessionStart hook). Never fails.

    Sets ``first_seen`` to 0 and forgets what the session was told. Does nothing when there is no usable
    state folder yet (no focus can exist then), and prints nothing, whatever happens.
    """
    try:
        from ideamap_lib import state

        if state.state_dir() is not None:
            state.write_session(state.session_id(), {"first_seen": 0.0, "told": {}})
    except Exception:  # a hook that runs when a session starts must never get in its way
        pass
    return 0


def seed_session() -> None:
    """Give this Claude session its ``first_seen`` if it has none yet (`cmd_serve` runs this). Never raises, silent.

    The prompt hook only knows a session once it has looked at a brainstorm folder, and a session that began in
    a project without one would then take the first focus the user sets for something that was there before it.
    Serving a brainstorm means the user is using ideamap in this session, and has to come before any "Set focus",
    so the session's record is made here: the state folder too, which is wanted now. What the session was told
    stays as it is. Nothing happens without a usable session id (the shared record is the hook's business).
    Writing the record is this session's first one, so old session files are pruned then, as the hook does.
    """
    try:
        from ideamap_lib import state

        sid = state.session_id()
        if sid is None:
            return
        record = state.read_session(sid)
        if record["first_seen"] is None:  # 0 (a reset session) is a time, not "none"
            record["first_seen"] = time.time()
            if state.write_session(sid, record):  # False for an unusable state: then there is nothing to do
                # the session's first record: without this, those who work outside ./brainstorms (so that the hook
                # never looks at a folder) would never prune
                state.prune_sessions()
    except Exception:  # serving a brainstorm must never fail, or change what it prints, because of this
        pass


def cmd_serve(args: argparse.Namespace) -> int:
    from ideamap_lib import lifecycle  # imported here so `changes`, which runs on every prompt, starts fast

    try:
        url = lifecycle.serve(Path(args.folder), args.port, args.foreground, not args.no_browser)
    except (NoRootError, RuntimeError, OSError) as e:
        raise CliError(e) from None
    seed_session()  # (not reached by a foreground server until it ends: the skill serves detached)
    print(url)
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    from ideamap_lib import lifecycle

    try:
        stopped = lifecycle.stop(Path(args.folder))
    except RuntimeError as e:
        raise CliError(e) from None
    if stopped:
        print("stopped")
    else:
        print("no server running for %s" % args.folder, file=sys.stderr)
    return 0


def cmd_export(args: argparse.Namespace) -> int:
    from ideamap_lib import share

    out = Path(args.output) if args.output else None
    warnings = []  # type: List[str]
    try:
        written = share.export_folder(Path(args.folder), out, args.overwrite, warn=warnings.append)
    except share.ShareError as e:
        raise CliError(e) from None
    finally:
        print_warnings(warnings)
    print(written)
    return 0


def cmd_import(args: argparse.Namespace) -> int:
    from ideamap_lib import share

    folder = Path(args.folder) if args.folder else None
    try:
        written = share.import_file(Path(args.file), folder, args.overwrite)
    except share.ShareError as e:
        raise CliError(e) from None
    print(written)
    return 0


def brainstorm_folders() -> List[Path]:
    """The ``./brainstorms/<slug>/`` folders the hook looks at, without ever following a symlink.

    The hook runs on every prompt in whatever project is open, a just-cloned one included, where a
    symlink can lead anywhere: ``./brainstorms`` itself being one makes the result empty, and an
    entry that is a symlink (to a folder or to anything else) is skipped, as is every entry whose
    name is not a slug or is longer than `MAX_FOLDER_NAME_LEN`. Only real directories are returned.
    """
    if BRAINSTORMS_DIR.is_symlink():
        return []
    try:
        with os.scandir(str(BRAINSTORMS_DIR)) as entries:
            return sorted(
                BRAINSTORMS_DIR / entry.name
                for entry in entries
                if len(entry.name) <= MAX_FOLDER_NAME_LEN
                and SLUG_RE.match(entry.name)
                and entry.is_dir(follow_symlinks=False)
            )
    except OSError:  # no ./brainstorms
        return []


def regular_file(path: Path) -> bool:
    """Is `path` a regular file itself? A symlink, a pipe, a folder or nothing is not (``lstat``: nothing is opened)."""
    try:
        return stat.S_ISREG(os.lstat(str(path)).st_mode)
    except OSError:
        return False


def focus_line(folder: Path, focus_id: str, told: Optional[str]) -> str:
    """The announcement of a focus: fixed wording, the folder through `printable_path`, and ids that are valid slugs.

    `focus_id` comes from `state.read_focus` and `told` from `state.read_session`, which accept slugs only.
    """
    was = " (was %s)" % told if told is not None else ""
    return "ideamap: focus for %s is %s%s; use the ideamap skill's context command before answering." % (
        printable_path(folder), focus_id, was
    )


def is_news(focus: dict, told: Optional[str], first_seen: Optional[float]) -> bool:
    """Should a session that was last told `told` be told this focus? Not when it was told this idea already.

    Otherwise when it was told another one (a change), or when the focus was set after the session's first prompt.
    A session without a ``first_seen`` has had no prompt yet: whatever focus exists is not news to it, and
    ``0`` (what `focus-reset` stores) predates every focus, so then every focus is.
    """
    if told == focus["id"]:
        return False
    return told is not None or (first_seen is not None and focus["set_at"] > first_seen)


class FocusNotice:
    """The focus lines for this prompt, and what the session is to remember once they were shown.

    The two steps are apart for the same reason as `activity.Pending`: the record is written only after the
    text was printed, so that a failed print loses nothing (the next prompt announces again).
    """

    def __init__(self, state=None, sid: Optional[str] = None, session: Optional[dict] = None, announced=()) -> None:
        self.lines = [line for _, _, line in announced]  # in folder order
        self._state, self._sid, self._session = state, sid, session
        self._announced = list(announced)  # (folder key, idea id, line)

    def commit(self) -> None:
        """Record what was told, and the session's first prompt; prune old session files on that first record.

        Nothing is written when there is nothing new to record. A state that cannot be written is a state
        without this feature: once the session has a ``first_seen`` the same lines come again with the next
        prompt; if even the first write fails there is no ``first_seen`` and nothing is ever announced to the
        session (bounded, and safe). Never raises.
        """
        if self._state is None or self._session is None:
            return
        try:
            told = self._session["told"]
            for key, focus_id, _ in self._announced:
                told.pop(key, None)  # added again last: the newest entries are the ones kept when the list is cut
                told[key] = focus_id
            first_run = self._session["first_seen"] is None
            if first_run:
                self._session["first_seen"] = time.time()
            if (first_run or self._announced) and self._state.write_session(self._sid, self._session) and first_run:
                self._state.prune_sessions()  # once per session, not on every prompt
        except Exception:  # the hook never fails
            pass


def announce_focus(folders: List[Path]) -> FocusNotice:
    """The focus announcements for `folders`. Never raises.

    At most `MAX_FOLDERS_READ` or `state.MAX_TOLD` of the folders (the fewer) are looked at: a session's record
    can then hold everything it was told (no endless re-announcing), and the lines (at most 24 of about 290
    characters) stay well inside the budget, though they are never dropped for it.

    The focus is the user's, kept outside every project (`ideamap_lib.state`), so what it says about a folder
    is only trusted as far as its validation goes: an idea id that is a slug. The idea must exist as a regular
    file in the folder (a symlink, a pipe or a folder of that name is never announced). The line is built from
    fixed words, the folder path and slugs; nothing in the idea files is read.

    `state` is imported here, and only when there is a folder to look at, so that a prompt in a project
    without any brainstorm folder costs nothing for this and makes no state. When there is one, the first
    `FocusNotice.commit` of a session makes the state folder and the session's record (its ``first_seen``),
    so that the very first focus a user ever sets finds a session that already knows when it began.
    """
    if not folders:
        return FocusNotice()
    try:
        from ideamap_lib import state  # imported here so `changes`, which runs on every prompt, starts fast

        sid = state.session_id()
        session = state.read_session(sid)  # once per run: it is the same record for every folder
        announced = []
        for folder in folders[: min(MAX_FOLDERS_READ, state.MAX_TOLD)]:
            try:
                focus = state.read_focus(folder)
                if focus is None or not regular_file(folder / (focus["id"] + ".md")):
                    continue
                key = state.folder_key(folder)
                told = session["told"].get(key)
                if is_news(focus, told, session["first_seen"]):
                    announced.append((key, focus["id"], focus_line(folder, focus["id"], told)))
            except Exception:  # one folder's trouble is not another's
                continue
        return FocusNotice(state, sid, session, announced)
    except Exception:  # whatever it is, the prompt goes on with the change reports
        return FocusNotice()


def cmd_changes(args: argparse.Namespace) -> int:
    """Print what the model should know before this prompt: a changed focus, then the app edits not reported yet.

    Nothing at all is printed when there is neither (this runs on every prompt). The text goes to Claude, so
    it holds fixed words, folder paths (escaped), action names and ids that are slugs, never idea text.

    Without a folder only ``./brainstorms/<slug>/`` is scanned (see `brainstorm_folders`), where ``<slug>``
    is a name ideamap itself creates (a-z, 0-9, '-'): the output goes to Claude, and a folder name from a
    cloned repository is text that must not reach it. An explicit folder is the caller's own choice (it may be
    a symlink); its path is printed escaped. The log and seen files inside a folder are never followed through
    a symlink either way (see `ideamap_lib.activity.read_pending`).

    The focus lines come first (see `announce_focus`), then one report per folder, then a last line
    ``\u2026and N more folders``. In all at most `MAX_OUTPUT_CHARS` characters are printed: a report that would
    not fit is dropped whole and counted in that last line, its entries stay unread for the next prompt (the
    focus lines are never dropped, and a report that is first in the output is printed whatever its size, or
    it could never be). The count line has its room kept (`MORE_FOLDERS_RESERVE`).

    The hook never fails and one folder never sinks another: whatever goes wrong for a folder, it is skipped.
    A run names at most `MAX_FOLDERS_REPORTED` folders and reads at most `MAX_FOLDERS_READ` logs and
    `MAX_RUN_CANDIDATES` entry-like lines, in sorted order; the folders after that are only counted
    and their entries are left unread for the next prompts, so a repository with hundreds of folders costs
    a bounded time and a bounded amount of text per prompt.
    Offsets and the session's record are stored only after the text has been printed: a failure before that
    loses nothing.
    """
    folders = [Path(args.folder)] if args.folder is not None else brainstorm_folders()
    notice = announce_focus(folders)
    stream = sys.stdout

    def cost(text: str) -> int:  # what it takes of the budget, as it will be shown, with its line end
        return len(shown_on(stream, text)) + 1

    used = sum(cost(line) for line in notice.lines)
    reports, pendings = [], []
    more_folders, folders_read, candidates_left = 0, 0, MAX_RUN_CANDIDATES
    out_of_room = False
    for folder in folders:
        try:
            if (
                out_of_room
                or len(reports) >= MAX_FOLDERS_REPORTED
                or folders_read >= MAX_FOLDERS_READ
                or candidates_left <= 0
            ):
                if has_unread(folder):
                    more_folders += 1
                continue
            pending = read_pending(folder, candidates_left)
            if pending is None:
                continue
            report = format_changes(folder, pending.entries) if pending.entries else None
            report_cost = cost(report) if report is not None else 0
        except Exception:  # whatever it is, the prompt must go on, and with the other folders' reports
            continue
        folders_read += 1 if pending.read_bytes else 0
        candidates_left -= pending.candidates
        if report is not None:
            if (notice.lines or reports) and used + report_cost + MORE_FOLDERS_RESERVE > MAX_OUTPUT_CHARS:
                out_of_room = True  # dropped whole, and not marked as seen: it is reported by a later prompt
                more_folders += 1
                continue
            reports.append(report)
            used += report_cost
        pendings.append(pending)
    lines = notice.lines + reports
    if lines and more_folders:
        lines.append("\u2026and %d more folders" % more_folders)
    if lines:
        text = "\n".join(lines)
        try:
            try:
                print(text)
            except UnicodeEncodeError:  # a terminal that cannot show the ellipsis: never fail the prompt
                print(text.encode("ascii", "backslashreplace").decode("ascii"))
            sys.stdout.flush()
        except Exception:  # nothing (or not everything) was shown: leave every offset where it was
            discard_stdout()  # or the final flush at exit fails again, and the process exits 120
            return 0
    notice.commit()
    for pending in pendings:
        try:
            pending.commit()
        except Exception:
            pass
    return 0


def discard_stdout() -> None:
    """Point file descriptor 1 at the null device, so that what is still buffered for stdout goes nowhere.

    After a failed write to a pipe nobody reads, Python flushes stdout once more at exit; that fails too and
    makes the exit status 120. The hook must exit 0 whatever happens, so the descriptor is replaced first.
    Nothing is done when stdout is not descriptor 1 (a caller that captures the output in memory).
    """
    try:
        if sys.stdout.fileno() != 1:
            return
        null = os.open(os.devnull, os.O_WRONLY)
        try:
            os.dup2(null, 1)
        finally:
            os.close(null)
    except (AttributeError, OSError, ValueError):  # no stdout, one without a descriptor (io.UnsupportedOperation), ...
        pass


def port_number(text: str) -> int:
    try:
        port = int(text)
    except ValueError:
        port = -1
    if not 0 <= port <= 65535:
        raise argparse.ArgumentTypeError("%r is not a port number (0-65535)" % text)
    return port


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ideamap", description="A live map of a brainstorm, one Markdown file per idea."
    )
    sub = parser.add_subparsers(dest="command", required=True, metavar="<command>")

    outline = sub.add_parser("outline", help="print the idea tree as an indented outline")
    outline.add_argument("folder", help="brainstorm folder")
    outline.set_defaults(func=cmd_outline)

    context = sub.add_parser("context", help="print the branch card of an idea (its context, rebuilt from the files)")
    context.add_argument("folder", help="brainstorm folder")
    context.add_argument("id", help="idea id (the file name without .md)")
    context.set_defaults(func=cmd_context)

    lint = sub.add_parser("lint", help="list ideas with missing template sections, undecided questions, broken pages")
    lint.add_argument("folder", help="brainstorm folder")
    lint.add_argument("id", nargs="?", help="look at this idea only, and say so when it has no full page")
    lint.set_defaults(func=cmd_lint)

    log = sub.add_parser("log", help="add a dated entry (with the git commit) to an idea's history")
    log.add_argument("folder", help="brainstorm folder")
    log.add_argument("id", help="idea id (the file name without .md)")
    log.add_argument("entry", nargs="+", help="what was done and found (one or two short sentences)")
    log.set_defaults(func=cmd_log)

    focus = sub.add_parser("focus", help="show, set or clear the idea you are working on (kept outside the project)")
    focus.add_argument("folder", help="brainstorm folder")
    focus.add_argument("id", nargs="?", help="idea id to focus (default: show the current focus)")
    focus.add_argument("--clear", action="store_true", help="remove the focus")
    focus.set_defaults(func=cmd_focus)

    # run by a hook, not by people, so it is not listed: no `help` makes argparse leave it out of the command list
    # (`help=argparse.SUPPRESS` does not: it lists the command with the text "==SUPPRESS==")
    focus_reset = sub.add_parser("focus-reset")
    focus_reset.set_defaults(func=cmd_focus_reset)

    serve = sub.add_parser("serve", help="serve the idea map in the browser (reuses a running server)")
    serve.add_argument("folder", help="brainstorm folder")
    serve.add_argument("--port", type=port_number, help="port to listen on (default: first free port from 8765)")
    serve.add_argument("--no-browser", action="store_true", help="do not open the browser")
    serve.add_argument("--foreground", action="store_true", help="run in this terminal instead of detaching")
    serve.set_defaults(func=cmd_serve)

    stop = sub.add_parser("stop", help="stop the server for a brainstorm folder")
    stop.add_argument("folder", help="brainstorm folder")
    stop.set_defaults(func=cmd_stop)

    export = sub.add_parser("export", help="write a brainstorm as one self-contained HTML file")
    export.add_argument("folder", help="brainstorm folder")
    export.add_argument("-o", "--output", help="file to write (default: ./<folder name>.html)")
    export.add_argument("--overwrite", action="store_true", help="replace the output file if it exists")
    export.set_defaults(func=cmd_export)

    import_ = sub.add_parser("import", help="turn an exported HTML file back into a brainstorm folder")
    import_.add_argument("file", help="HTML file written by export")
    import_.add_argument("folder", nargs="?", help="folder to write (default: ./brainstorms/<name in the file>)")
    import_.add_argument("--overwrite", action="store_true", help="replace the idea files already in the folder")
    import_.set_defaults(func=cmd_import)

    changes = sub.add_parser("changes", help="list edits made in the app since the last call")
    changes.add_argument("folder", nargs="?", help="brainstorm folder (default: every ./brainstorms/<slug>/)")
    changes.set_defaults(func=cmd_changes)
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except CliError as e:
        print("error: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
