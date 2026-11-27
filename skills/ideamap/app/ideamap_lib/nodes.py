"""Node file format, tree building and outline rendering for ideamap.

One idea is one Markdown file: a flat ``key: value`` frontmatter block, a free-form
details section, and a ``## Notes`` section that belongs to the human.
"""
import re
import unicodedata
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Set, Tuple

SLUG_RE = re.compile(r"^[a-z0-9-]+\Z")
KINDS = ("topic", "question", "option")
STATUSES = ("open", "chosen", "rejected", "parked")

ROOT_ID = "root"
BRAINSTORMS_DIR = Path("brainstorms")  # where brainstorms live by default, relative to the working directory
NOTES_HEADING = "## Notes"
SLUG_MAX_LEN = 48


class NodeFormatError(ValueError):
    """A node file could not be parsed."""


class NoRootError(ValueError):
    """There is no node with id ``root``."""


@dataclass
class Node:
    id: str
    fields: Dict[str, str]  # frontmatter without "id", in file order
    details: str = ""
    notes: str = ""
    mtime: float = field(default=0.0, compare=False)

    @property
    def title(self) -> str:
        return self.fields.get("title", "")

    @property
    def parent(self) -> str:
        return self.fields.get("parent", "")

    @property
    def kind(self) -> str:
        return self.fields.get("kind", "")

    @property
    def status(self) -> str:
        return self.fields.get("status", "")

    @property
    def summary(self) -> str:
        return self.fields.get("summary", "")

    @property
    def created(self) -> str:
        return self.fields.get("created", "")

    def to_json(self, with_mtime: bool = True) -> dict:
        d = {
            "id": self.id,
            "fields": dict(self.fields),
            "details": self.details,
            "notes": self.notes,
        }
        if with_mtime:
            d["mtime"] = self.mtime
        return d

    @staticmethod
    def from_json(d: dict) -> "Node":
        return Node(
            id=d["id"],
            fields={k: v for k, v in d.get("fields", {}).items() if k != "id"},
            details=d.get("details", ""),
            notes=d.get("notes", ""),
            mtime=float(d.get("mtime", 0.0)),
        )


def clean_value(v: str) -> str:
    """Make a value safe for a one-line frontmatter entry."""
    return re.sub(r"\r\n|\n|\r", " ", v).strip()


def valid_field_key(key: str) -> bool:
    """True when `key` can be a frontmatter key and read back unchanged (one line, no ':', no edge whitespace)."""
    return bool(key) and ":" not in key and clean_value(key) == key


def normalize_newlines(text: str) -> str:
    """``\\r`` and ``\\r\\n`` become ``\\n``: a reload (universal newlines) sees them as line breaks."""
    return re.sub(r"\r\n?", "\n", text)


def has_notes_heading(details: str) -> bool:
    """True when a line of `details` (newlines normalized) would start the Notes section on reload."""
    return NOTES_HEADING in details.split("\n")


def parse_node(node_id: str, text: str) -> Node:
    lines = text.replace("\r\n", "\n").split("\n")
    if lines[0] != "---":
        raise NodeFormatError("missing frontmatter (file must start with '---')")
    try:
        end = lines.index("---", 1)
    except ValueError:
        raise NodeFormatError("unterminated frontmatter (no closing '---')") from None

    fields = {}  # type: Dict[str, str]
    for line in lines[1:end]:
        key, sep, value = line.partition(":")
        key = key.strip()
        if not sep or not key or key == "id":
            continue
        fields[key] = value.strip()

    body = lines[end + 1:]
    if NOTES_HEADING in body:
        split = body.index(NOTES_HEADING)
        details_lines, notes_lines = body[:split], body[split + 1:]
    else:
        details_lines, notes_lines = body, []
    return Node(
        id=node_id,
        fields=fields,
        details="\n".join(details_lines).strip("\n"),
        notes="\n".join(notes_lines).strip("\n"),
    )


def serialize_node(node: Node) -> str:
    out = ["---\n", "id: %s\n" % node.id]
    for key, value in node.fields.items():
        if key != "id":
            out.append("%s: %s\n" % (key, clean_value(value)))
    out.append("---\n")
    if node.details:
        out.append(node.details + "\n\n")
    out.append(NOTES_HEADING + "\n")
    if node.notes:
        out.append(node.notes + "\n")
    return "".join(out)


def load_folder(folder: Path) -> Tuple[List[Node], List[str]]:
    """Load every ``<slug>.md`` in `folder`; return (nodes, warnings for skipped files)."""
    nodes = []  # type: List[Node]
    warnings = []  # type: List[str]
    for path in sorted(Path(folder).glob("*.md")):
        if path.name.startswith(".") or not path.is_file():
            continue
        if not SLUG_RE.match(path.stem):
            warnings.append("%s: file name is not a valid id (use a-z, 0-9 and '-')" % path.name)
            continue
        try:
            # stat before reading: an edit in between must leave the mtime older, never newer, than the text
            mtime = path.stat().st_mtime
            node = parse_node(path.stem, path.read_text(encoding="utf-8"))
            node.mtime = mtime
        except NodeFormatError as e:
            warnings.append("%s: %s" % (path.name, e))
            continue
        except (OSError, UnicodeDecodeError) as e:
            # the exception class only: str(e) can carry the absolute path
            warnings.append("%s: unreadable (%s)" % (path.name, type(e).__name__))
            continue
        nodes.append(node)
    return nodes, warnings


@dataclass
class Tree:
    root: str
    children: Dict[str, List[str]]
    orphans: Set[str]


def build_tree(nodes: List[Node]) -> Tree:
    """Build a true tree from declared parents.

    Orphans (missing or self parent) and one node per leftover cycle are attached
    to the root, after its regular children, and flagged in ``Tree.orphans``.
    """
    by_id = {n.id: n for n in nodes}
    if ROOT_ID not in by_id:
        raise NoRootError("no root node (expected a node with id 'root')")

    def order(node_id: str) -> Tuple[str, str]:
        return (by_id[node_id].created, node_id)

    children = {node_id: [] for node_id in by_id}  # type: Dict[str, List[str]]
    orphan_ids = []  # type: List[str]
    for node in nodes:
        if node.id == ROOT_ID:
            continue
        if node.parent in by_id and node.parent != node.id:
            children[node.parent].append(node.id)
        else:
            orphan_ids.append(node.id)
    for kids in children.values():
        kids.sort(key=order)

    orphans = set()  # type: Set[str]
    reachable = set()  # type: Set[str]

    def mark_reachable(start: str) -> None:
        stack = [start]
        while stack:
            current = stack.pop()
            if current not in reachable:
                reachable.add(current)
                stack.extend(children[current])

    for node_id in sorted(orphan_ids, key=order):
        children[ROOT_ID].append(node_id)
        orphans.add(node_id)
    mark_reachable(ROOT_ID)

    while len(reachable) < len(by_id):
        breaker = min((i for i in by_id if i not in reachable), key=order)
        children[by_id[breaker].parent].remove(breaker)
        children[ROOT_ID].append(breaker)
        orphans.add(breaker)
        mark_reachable(breaker)

    return Tree(root=ROOT_ID, children=children, orphans=orphans)


def descendants(tree: Tree, node_id: str) -> List[str]:
    """All nodes below `node_id` in preorder (excluding `node_id`); loop-safe."""
    result = []  # type: List[str]
    visited = {node_id}
    stack = list(reversed(tree.children.get(node_id, [])))
    while stack:
        current = stack.pop()
        if current in visited:
            continue
        visited.add(current)
        result.append(current)
        stack.extend(reversed(tree.children.get(current, [])))
    return result


def slugify_unique(title: str, taken: Iterable[str]) -> str:
    ascii_title = unicodedata.normalize("NFKD", title).encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_title.lower()).strip("-")
    slug = slug[:SLUG_MAX_LEN].strip("-") or "idea"
    taken_set = set(taken)
    candidate, n = slug, 2
    while candidate in taken_set:
        candidate = "%s-%d" % (slug, n)
        n += 1
    return candidate


def render_outline(nodes: List[Node], focus_id: Optional[str] = None, clean: Callable[[str], str] = str) -> str:
    """Plain-text outline of the tree, one indented line per node; the line of `focus_id` ends with `` (focus)``.

    Every piece of text from a file goes through `clean` (the CLI passes `activity.printable_text`, which keeps
    ordinary text as it is and escapes control, bidi and line-separator characters).
    """
    by_id = {n.id: n for n in nodes}
    tree = build_tree(nodes)
    lines = []  # type: List[str]
    stack = [(tree.root, 0)]
    while stack:
        node_id, depth = stack.pop()
        node = by_id[node_id]
        line = "%s%s [%s] %s" % ("  " * depth, clean(node_id), clean(node.status or "open"), clean(node.title))
        if node.summary:
            line += ": " + clean(node.summary)
        if node_id in tree.orphans:
            line += " (orphan)"
        if node_id == focus_id:
            line += " (focus)"
        lines.append(line + "\n")
        stack.extend((child, depth + 1) for child in reversed(tree.children[node_id]))
    return "".join(lines)


def now_iso() -> str:
    return datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
