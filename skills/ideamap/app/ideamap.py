#!/usr/bin/env python3
"""ideamap: keep a live map of a brainstorm as one Markdown file per idea."""
import argparse
import os
import sys
from pathlib import Path
from typing import List, Optional

from ideamap_lib.activity import format_changes, pending_changes
from ideamap_lib.nodes import BRAINSTORMS_DIR, SLUG_RE, NoRootError, load_folder, render_outline


class CliError(Exception):
    """A user-facing failure; main() prints it as ``error: <message>`` and exits 2."""


def print_warning(message: str) -> None:
    print("warning: " + message, file=sys.stderr)


def cmd_outline(args: argparse.Namespace) -> int:
    folder = Path(args.folder)
    if not folder.is_dir():
        raise CliError("not a folder: %s" % folder)
    nodes, warnings = load_folder(folder)
    for warning in warnings:
        print_warning(warning)
    try:
        sys.stdout.write(render_outline(nodes))
    except NoRootError:
        raise CliError("no root.md in %s" % folder) from None
    return 0


def cmd_serve(args: argparse.Namespace) -> int:
    from ideamap_lib import lifecycle  # imported here so `changes`, which runs on every prompt, starts fast

    try:
        url = lifecycle.serve(Path(args.folder), args.port, args.foreground, not args.no_browser)
    except (NoRootError, RuntimeError, OSError) as e:
        raise CliError(e) from None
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
    try:
        written = share.export_folder(Path(args.folder), out, args.overwrite, warn=print_warning)
    except share.ShareError as e:
        raise CliError(e) from None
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
    name is not a slug. Only real directories are returned.
    """
    if BRAINSTORMS_DIR.is_symlink():
        return []
    try:
        with os.scandir(str(BRAINSTORMS_DIR)) as entries:
            return sorted(
                BRAINSTORMS_DIR / entry.name
                for entry in entries
                if SLUG_RE.match(entry.name) and entry.is_dir(follow_symlinks=False)
            )
    except OSError:  # no ./brainstorms
        return []


def cmd_changes(args: argparse.Namespace) -> int:
    """Print the app edits not reported yet; nothing at all when there are none (this runs on every prompt).

    Without a folder only ``./brainstorms/<slug>/`` is scanned (see `brainstorm_folders`), where ``<slug>``
    is a name ideamap itself creates (a-z, 0-9, '-'): the output goes to Claude, and a folder name from a
    cloned repository is text that must not reach it. An explicit folder is the caller's own choice (it may be
    a symlink); its path is printed escaped. The log and seen files inside a folder are never followed through
    a symlink either way (see `ideamap_lib.activity.pending_changes`).
    """
    folders = [Path(args.folder)] if args.folder is not None else brainstorm_folders()
    reports = []
    for folder in folders:
        entries = pending_changes(folder)
        if entries:
            reports.append(format_changes(folder, entries))
    if reports:
        text = "\n".join(reports)
        try:
            print(text)
        except UnicodeEncodeError:  # a terminal that cannot show the ellipsis of a long list: never fail the prompt
            print(text.encode("ascii", "backslashreplace").decode("ascii"))
    return 0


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
