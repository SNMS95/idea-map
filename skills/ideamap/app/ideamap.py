#!/usr/bin/env python3
"""ideamap: keep a live map of a brainstorm as one Markdown file per idea."""
import argparse
import sys
from pathlib import Path
from typing import List, Optional

from ideamap_lib.nodes import NoRootError, load_folder, render_outline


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


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ideamap", description="A live map of a brainstorm, one Markdown file per idea."
    )
    sub = parser.add_subparsers(dest="command", required=True, metavar="<command>")

    outline = sub.add_parser("outline", help="print the idea tree as an indented outline")
    outline.add_argument("folder", help="brainstorm folder")
    outline.set_defaults(func=cmd_outline)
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
