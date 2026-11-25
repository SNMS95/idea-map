#!/usr/bin/env python3
"""ideamap: keep a live map of a brainstorm as one Markdown file per idea."""
import argparse
import sys
from pathlib import Path
from typing import List, Optional

from ideamap_lib.activity import format_changes, pending_changes
from ideamap_lib.nodes import NoRootError, load_folder, render_outline

BRAINSTORMS_DIR = Path("brainstorms")


class CliError(Exception):
    """A user-facing failure; main() prints it as ``error: <message>`` and exits 2."""


def cmd_outline(args: argparse.Namespace) -> int:
    folder = Path(args.folder)
    if not folder.is_dir():
        raise CliError("not a folder: %s" % folder)
    nodes, warnings = load_folder(folder)
    for warning in warnings:
        print("warning: " + warning, file=sys.stderr)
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


def cmd_changes(args: argparse.Namespace) -> int:
    """Print the app edits not reported yet; nothing at all when there are none (this runs on every prompt)."""
    if args.folder is not None:
        folders = [Path(args.folder)]
    else:
        try:
            folders = sorted(p for p in BRAINSTORMS_DIR.iterdir() if p.is_dir())
        except OSError:  # no ./brainstorms
            folders = []
    reports = []
    for folder in folders:
        entries = pending_changes(folder)
        if entries:
            reports.append(format_changes(folder, entries))
    if reports:
        print("\n".join(reports))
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

    changes = sub.add_parser("changes", help="list edits made in the app since the last call")
    changes.add_argument("folder", nargs="?", help="brainstorm folder (default: every ./brainstorms/*/)")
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
