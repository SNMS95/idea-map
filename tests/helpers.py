from pathlib import Path
from typing import Optional

from ideamap_lib.nodes import Node, serialize_node


def write_node(
    folder: Path,
    node_id: str,
    *,
    parent: str = "root",
    kind: str = "option",
    status: str = "open",
    title: Optional[str] = None,
    summary: str = "",
    details: str = "",
    notes: str = "",
    created: str = "2026-01-01T00:00:00",
    **extra: str
) -> Path:
    """Write one node file into `folder` (via serialize_node) and return its path."""
    fields = {
        "title": node_id if title is None else title,
        "parent": parent,
        "kind": kind,
        "status": status,
        "summary": summary,
        "created": created,
    }
    fields.update(extra)
    path = Path(folder) / (node_id + ".md")
    path.write_text(serialize_node(Node(node_id, fields, details, notes)), encoding="utf-8")
    return path


def make_basic(tmp: Path) -> Path:
    """Create root, question q1 and options o1/o2 under q1 in `tmp`; return `tmp`."""
    write_node(tmp, "root", parent="", kind="topic")
    write_node(tmp, "q1", kind="question", created="2026-01-01T00:00:01")
    write_node(tmp, "o1", parent="q1", created="2026-01-01T00:00:02")
    write_node(tmp, "o2", parent="q1", created="2026-01-01T00:00:03")
    return Path(tmp)
