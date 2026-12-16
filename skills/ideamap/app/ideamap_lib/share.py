"""Single-file sharing for ideamap: ``export`` a brainstorm folder to one HTML page, ``import`` it back.

The page is ``index.html`` with its scripts inlined and every idea in a
``<script type="application/json" id="ideamap-data">`` block, with the full page of each idea that has a
write-up (and so the dated log on that page). An exported file comes from other people, so ``import`` treats it as untrusted: it validates every name and value with the same
checks the server applies to edits made in the app, and it replaces nothing until the whole file
has been validated and written to a staging folder.
"""
import errno
import json
import os
import re
import shutil
import stat
import uuid
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Set, Tuple

from ideamap_lib import pages, safeio
from ideamap_lib.nodes import (
    BRAINSTORMS_DIR,
    NOTES_HEADING,
    ROOT_ID,
    SLUG_RE,
    Node,
    has_notes_heading,
    load_folder,
    normalize_newlines,
    serialize_node,
    slugify_unique,
    valid_field_key,
)

APP_DIR = Path(__file__).resolve().parents[1]
FORMAT = 1
MAX_NODES = 5000
MAX_DATA_BYTES = 10 * 1024 * 1024  # the JSON in the data block
MAX_FILE_BYTES = MAX_DATA_BYTES + 2 * 1024 * 1024  # the page around it (the app code is ~0.4 MB)
MAX_INT_DIGITS = 20  # json.loads on Python < 3.11 takes quadratic time on a huge integer literal

DATA_OPEN = '<script type="application/json" id="ideamap-data">'
DATA_PLACEHOLDER = DATA_OPEN + "null</script>"
SCRIPT_SRC_RE = re.compile(r'<script src="([^"]*)"></script>')
ANY_SCRIPT_SRC_RE = re.compile(r"<script\b[^>]*\bsrc\s*=", re.IGNORECASE)
SCRIPT_CLOSE_RE = re.compile(r"</(script)", re.IGNORECASE)
SCRIPT_END_TAG_RE = re.compile(r"</script[\s/>]", re.IGNORECASE)
SCRIPT_OPEN_RE = re.compile(r"<script[\s/>]", re.IGNORECASE)
STAGE_PREFIX = ".ideamap-import-"


class ShareError(Exception):
    """An export or import that cannot be done; the message is shown to the user."""


# -- export --


def data_block_text(slug: str, nodes: List[Node], shared: Optional[Dict[str, Dict[str, str]]] = None) -> str:
    """The JSON for the data block, in the shape ``dataBlockText`` in model.js writes.

    Every ``<`` is written as the escape ``\\u003c`` (``json.loads`` and ``JSON.parse`` decode it), so the
    block can neither close its own tag (``</script>``) nor open the HTML tokenizer's double-escaped
    state (``<!--`` followed by ``<script``), which would stop the real closing tag from closing it.
    Non-ASCII characters are escapes too, which decode to the same text. `shared` has the pages by idea id
    (`pages.shared_page`); without any the block has no ``pages``, as in the files of older versions.
    """
    data = {"format": FORMAT, "slug": slug, "nodes": [n.to_json(with_mtime=False) for n in nodes]}  # type: dict
    if shared:
        data["pages"] = shared
    text = json.dumps(data, separators=(",", ":"))
    return text.replace("<", "\\u003c")


def export_folder(
    folder: Path,
    out: Optional[Path] = None,
    overwrite: bool = False,
    warn: Optional[Callable[[str], None]] = None,
) -> Path:
    """Write the brainstorm in `folder` as one HTML page and return its path (default ``./<slug>.html``).

    An existing output file is kept (``ShareError``) unless `overwrite`: a page that was edited and
    saved in the browser may hold changes the folder does not have. What is in the page: see `export_page`.
    """
    slug, page = export_page(folder, warn)
    target = Path(out) if out is not None else Path(slug + ".html")
    _write_page(target, page, overwrite)
    return target


def export_page(folder: Path, warn: Optional[Callable[[str], None]] = None) -> Tuple[str, str]:
    """``(slug, the HTML page)`` for the brainstorm in `folder`.

    Of the files in `folder` only the ideas (``<id>.md``) are read and, for an idea with a write-up, its page and
    its History. Files that cannot be loaded as ideas, and write-ups that cannot be read, are left out and reported
    through `warn`.
    """
    folder = Path(folder)
    if not folder.is_dir():
        raise ShareError("not a folder: %s" % folder)
    nodes, warnings = load_folder(folder)
    for warning in warnings:
        if warn is not None:
            warn(warning)
    if ROOT_ID not in {n.id for n in nodes}:
        raise ShareError("no root.md in %s" % folder)
    if len(nodes) > MAX_NODES:
        raise ShareError("more than %d ideas: too many to share as one file" % MAX_NODES)
    slug = _slug_of(folder)
    shared = {}
    for node in nodes:
        try:
            page = pages.shared_page(folder, node, nodes)
        except pages.PageError as e:
            if warn is not None:
                warn("%s/%s.html: %s; left out" % (pages.PAGES_DIR, node.id, e))
            continue
        if page is not None:
            shared[node.id] = page
    block = data_block_text(slug, nodes, shared)
    if len(block) > MAX_DATA_BYTES:  # ASCII: one byte per character
        raise ShareError("the ideas are too large to share as one file (limit %d MB)" % (MAX_DATA_BYTES >> 20))
    return slug, _build_page(block)


def _slug_of(folder: Path) -> str:
    """The folder's name as a valid slug (a name like ``My Ideas`` becomes ``my-ideas``)."""
    name = Path(os.path.abspath(str(folder))).name
    return name if SLUG_RE.match(name) else slugify_unique(name, ())


def _read_app_file(relative: str) -> str:
    path = (APP_DIR / relative).resolve()
    if not path.is_relative_to(APP_DIR.resolve()):
        raise ShareError("%s is not a file inside the app folder" % relative)
    try:
        return path.read_bytes().decode("utf-8")  # bytes: no newline translation
    except (OSError, UnicodeDecodeError):
        raise ShareError("cannot read %s from the app folder" % relative) from None


def _build_page(block: str) -> str:
    """``index.html`` with the data block filled in and every ``<script src>`` replaced by its code."""
    template = _read_app_file("index.html")
    if template.count(DATA_PLACEHOLDER) != 1:
        raise ShareError("index.html must contain the empty data block exactly once")
    page = template.replace(DATA_PLACEHOLDER, DATA_OPEN + block + "</script>")  # the block holds no '<'
    if ANY_SCRIPT_SRC_RE.search(SCRIPT_SRC_RE.sub("", page)):
        raise ShareError("index.html has a script tag that cannot be inlined")
    # a function, not a template string: script code is full of backslashes and '$&'
    return SCRIPT_SRC_RE.sub(lambda m: "<script>" + _script_body(m.group(1)) + "</script>", page)


def _script_body(reference: str) -> str:
    """The code of the script file `reference` (relative to the app folder), safe to put in a script tag."""
    body = _read_app_file(reference)
    body = SCRIPT_CLOSE_RE.sub(lambda m: "<\\/" + m.group(1), body)  # '<\/script' means '</script' in JS
    if _swallows_closing_tag(body):
        raise ShareError("%s would break the page: '<!--' followed by '<script' hides the closing tag" % reference)
    return body


def _swallows_closing_tag(body: str) -> bool:
    """True when `body` has a ``<!--`` followed by ``<script`` before the next ``-->``.

    The HTML tokenizer then enters its double-escaped state, where the real ``</script>`` does not
    end the element. (``<!-->`` and ``<!--->`` end the comment at once, so the search for ``-->``
    starts two characters into the ``<!--``.)
    """
    pos = 0
    while True:
        start = body.find("<!--", pos)
        if start < 0:
            return False
        end = body.find("-->", start + 2)
        if end < 0:
            end = len(body)
        if SCRIPT_OPEN_RE.search(body, start + 4, end):
            return True
        pos = end + 3


def _write_page(out: Path, page: str, overwrite: bool) -> None:
    data = page.encode("utf-8")
    try:
        if overwrite:
            # a new hidden temp file under a random name, then a rename: never through a symlink planted
            # at a guessable temp name, and a symlink at `out` itself is replaced, not followed.
            # 0o666 before the umask, as a plain write gives
            safeio.write_atomically(out, data, 0o666)
            return
        with open(str(out), "xb") as f:  # exclusive: never replaces a file that appeared in the meantime
            try:
                f.write(data)
            except BaseException:
                f.close()
                out.unlink(missing_ok=True)
                raise
    except FileExistsError:
        raise ShareError("%s already exists (use --overwrite to replace it)" % out) from None
    except OSError as e:
        raise ShareError("cannot write %s: %s" % (out, e.strerror or type(e).__name__)) from None


# -- import --


def import_file(html: Path, folder: Optional[Path] = None, overwrite: bool = False) -> Path:
    """Write the ideas in the exported page `html` as one ``<id>.md`` file each; return the folder.

    The default folder is ``./brainstorms/<slug>``, and it is refused when ``./brainstorms`` or that folder is
    a symlink (a cloned repository could use one to send the import, and with `overwrite` the removal of the
    idea files, to a folder outside the project). A folder given explicitly may be a symlink, the caller chose
    it, but not together with `overwrite`, which deletes files and so never goes through a link (the refusal
    shows the path as given). Ideas are never merged into what is there: a folder
    that already holds any ``*.md`` file is refused unless `overwrite`, which replaces every idea file
    (``<id>.md`` with a valid id, whether or not it loads) and leaves other files alone; write-ups
    (``pages/<id>.html``) are replaced only where the page brings one, and are cleaned first. Nothing is
    created, replaced or removed unless the whole page is valid, and a failure while writing puts
    everything back.
    """
    slug, nodes, write_ups = _parse_page(_read_page(Path(html)))
    if folder is None:
        target = BRAINSTORMS_DIR / slug
        _refuse_symlink(BRAINSTORMS_DIR)
        _refuse_symlink(target)
    else:
        target = Path(folder)
        if overwrite and _is_symlink(target):
            raise ShareError("refusing to overwrite through a symlink: %s; pass the real folder" % target)
    texts = {}  # type: Dict[str, str]
    for node in nodes:
        text = serialize_node(node)
        try:
            text.encode("utf-8")
        except UnicodeEncodeError:
            raise ShareError("idea %s has text that cannot be stored as UTF-8" % node.id) from None
        texts[node.id + ".md"] = text
    stale = _files_to_replace(target, set(texts), overwrite)
    stale += _pages_to_replace(target, {node_id + ".html" for node_id in write_ups}, overwrite)
    for node_id, text in write_ups.items():
        texts[_page_name(node_id + ".html")] = text
    _install(target, texts, stale)
    return target


def _page_name(name: str) -> str:
    """The name of a page file as `_install` takes it: relative to the brainstorm folder."""
    return pages.PAGES_DIR + "/" + name


def _is_symlink(path: Path) -> bool:
    """Whether `path` itself (its last component) is a symlink, dangling or not; False when it does not exist."""
    try:
        return stat.S_ISLNK(os.lstat(str(path)).st_mode)
    except OSError:  # missing, or something in the way: the later steps say what is wrong
        return False


def _refuse_symlink(path: Path) -> None:
    """Raise ``ShareError`` when `path` (the default import target, relative as ideamap names it) is a symlink.

    The message must not hand the caller the way round it: it does not suggest passing that folder again
    (explicitly, or with ``--overwrite``), it asks for a different one.
    """
    if _is_symlink(path):
        raise ShareError("%s is a symlink, so import refuses it (a repository you did not write could point it "
                         "anywhere). Ask the user for a different folder that is not this link." % path)


def _read_page(html: Path) -> str:
    try:
        with open(str(html), "rb") as f:
            data = f.read(MAX_FILE_BYTES + 1)
    except OSError as e:
        raise ShareError("cannot read %s: %s" % (html, e.strerror or type(e).__name__)) from None
    if len(data) > MAX_FILE_BYTES:
        raise ShareError("%s is too large to be an ideamap export" % html)
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ShareError("%s is not a UTF-8 text file" % html) from None


def _small_int(literal: str) -> int:
    if len(literal) > MAX_INT_DIGITS:
        raise ValueError("number too long")
    return int(literal)


def _parse_page(text: str) -> Tuple[str, List[Node], Dict[str, str]]:
    """(slug, nodes, write-ups) from the data block of the page `text`; ``ShareError`` unless every part is valid.

    The write-ups are the texts of the files to write, by idea id.
    """
    start = text.find(DATA_OPEN)
    if start < 0:
        raise ShareError("no ideamap data block found: not a page exported by ideamap")
    start += len(DATA_OPEN)
    end = SCRIPT_END_TAG_RE.search(text, start)
    if end is None:
        raise ShareError("the ideamap data block is never closed")
    block = text[start:end.start()]
    if len(block.encode("utf-8")) > MAX_DATA_BYTES:
        raise ShareError("the ideamap data is too large (limit %d MB)" % (MAX_DATA_BYTES >> 20))
    try:
        data = json.loads(block, parse_int=_small_int)
    except (ValueError, RecursionError):
        raise ShareError("the ideamap data is not valid JSON") from None
    if data is None:
        raise ShareError("the data block is empty: there is no brainstorm in this file")
    if not isinstance(data, dict):
        raise ShareError("the ideamap data must be a JSON object")
    version = data.get("format")
    if type(version) is not int or version != FORMAT:
        raise ShareError("unsupported ideamap data format %s (expected %d)" % (_show(version), FORMAT))
    slug = data.get("slug")
    if not _is_slug(slug):
        raise ShareError("invalid slug %s (use a-z, 0-9 and '-')" % _show(slug))
    raw_nodes = data.get("nodes")
    if not isinstance(raw_nodes, list):
        raise ShareError("the ideamap data has no list of nodes")
    if len(raw_nodes) > MAX_NODES:
        raise ShareError("more than %d ideas: refusing to import" % MAX_NODES)
    nodes = [_node_from_json(raw) for raw in raw_nodes]
    seen = set()
    for node in nodes:
        if node.id in seen:
            raise ShareError("duplicate idea id %s" % node.id)
        seen.add(node.id)
    if ROOT_ID not in seen:
        raise ShareError("no root idea (expected a node with id 'root')")
    return slug, nodes, _write_ups_from_json(data.get("pages", {}), seen)


def _write_ups_from_json(raw: object, ids: Set[str]) -> Dict[str, str]:
    """The text of ``pages/<id>.html`` for each page in the data block, cleaned (`pages.page_file_text`).

    Only ``written`` and ``body`` are used: the parts around the body are built anew from the imported ideas.
    """
    if not isinstance(raw, dict):
        raise ShareError("pages must be an object")
    texts = {}
    for node_id, page in raw.items():
        if node_id not in ids:
            raise ShareError("a page for no such idea: %s" % _show(node_id))
        if not isinstance(page, dict):
            raise ShareError("%s: the page must be an object" % node_id)
        written, body = page.get("written", ""), page.get("body")
        for name, value in (("written", written), ("body", body)):
            if not isinstance(value, str):
                raise ShareError("%s: %s must be text" % (node_id, name))
        if written and not pages.is_stamp(written):
            raise ShareError("%s: written must be a time like 2026-01-31T12:00:00" % node_id)
        if len(body) <= pages.MAX_PAGE:  # else it is not worth cleaning
            text = pages.page_file_text(written, body)
            try:
                size = len(text.encode("utf-8"))
            except UnicodeEncodeError:
                raise ShareError("the page of %s has text that cannot be stored as UTF-8" % node_id) from None
            if size <= pages.MAX_PAGE:
                texts[node_id] = text
                continue
        raise ShareError("%s: the page is over %d KiB" % (node_id, pages.MAX_PAGE // 1024))
    return texts


def _node_from_json(raw: object) -> Node:
    """One validated node. A missing ``fields``, ``details`` or ``notes`` is empty; anything else odd is refused.

    The ``id`` field is not special-cased: ``serialize_node`` always writes the node's own id and skips it.
    """
    if not isinstance(raw, dict):
        raise ShareError("every node must be an object, found %s" % _show(raw))
    node_id = raw.get("id")
    if not _is_slug(node_id):
        raise ShareError("invalid node id %s (use a-z, 0-9 and '-')" % _show(node_id))
    fields_in = raw.get("fields", {})
    if not isinstance(fields_in, dict):
        raise ShareError("%s: fields must be an object" % node_id)
    fields = {}  # type: Dict[str, str]
    for key, value in fields_in.items():
        if not valid_field_key(key):
            raise ShareError("%s: invalid field name %s" % (node_id, _show(key)))
        if not isinstance(value, str):
            raise ShareError("%s: field %s must be text" % (node_id, _show(key)))
        fields[key] = value  # serialize_node collapses newlines in values
    details = _text_of(raw, "details", node_id)
    notes = _text_of(raw, "notes", node_id)
    if has_notes_heading(details):
        # on reload this line would start the Notes section and swallow the rest of the details
        raise ShareError("%s: details must not contain a '%s' line" % (node_id, NOTES_HEADING))
    return Node(node_id, fields, details, notes)


def _text_of(raw: dict, name: str, node_id: str) -> str:
    """``raw[name]`` (empty when missing) as a reload of the written file will read it: ``\\n`` newlines."""
    value = raw.get(name, "")
    if not isinstance(value, str):
        raise ShareError("%s: %s must be text" % (node_id, name))
    return normalize_newlines(value)


def _is_slug(value: object) -> bool:
    return isinstance(value, str) and SLUG_RE.match(value) is not None


def _show(value: object) -> str:
    """`value` as text for an error message, shortened: it comes from a file we do not trust."""
    text = repr(value)
    return text if len(text) <= 40 else text[:37] + "..."


def _files_to_replace(target: Path, new_names: Set[str], overwrite: bool) -> List[str]:
    """The names in `target` that ``--overwrite`` removes; ``ShareError`` if the import must not go ahead.

    Removed: ``<id>.md`` files with a valid id (what the app treats as ideas, loadable or not).
    Kept: everything else, such as ``Readme.md``, other files and the server's ``.ideamap-*`` files;
    a kept file that a new file would land on (see `_clashing_files`) refuses the import instead,
    before anything is changed.
    """
    if not target.exists():
        return []
    if not target.is_dir():
        raise ShareError("not a folder: %s" % target)
    try:
        names = sorted(os.listdir(str(target)))
    except OSError as e:
        raise ShareError("cannot read %s: %s" % (target, e.strerror or type(e).__name__)) from None
    if any(n.lower().endswith(".md") for n in names) and not overwrite:
        raise ShareError("%s already has .md files; import never merges (use --overwrite to replace the ideas)"
                         % target)
    stale = [n for n in names if n.endswith(".md") and SLUG_RE.match(n[:-3])
             and ((target / n).is_symlink() or (target / n).is_file())]
    def same_file(a: str, b: str) -> bool:
        try:
            return os.path.samestat(os.lstat(str(target / a)), os.lstat(str(target / b)))
        except OSError:
            return False

    clashes = _clashing_files(names, stale, new_names, lambda n: os.path.lexists(str(target / n)), same_file)
    if clashes:
        raise ShareError("%s would be overwritten by an idea of the same name; rename or remove it first"
                         % (target / clashes[0]))
    return stale


def _pages_to_replace(target: Path, new_names: Set[str], overwrite: bool) -> List[str]:
    """The page files (as `_page_name` gives them) that the import replaces; ``ShareError`` if it must not go ahead.

    Only a page that the import brings is replaced, and only with `overwrite`: like the History, the other
    write-ups in the folder stay.
    """
    directory = target / pages.PAGES_DIR
    if not new_names or not os.path.lexists(str(directory)):
        return []
    if not stat.S_ISDIR(os.lstat(str(directory)).st_mode):  # never write through a symlink
        raise ShareError("%s is not a real folder (a symlink or a file)" % directory)
    try:
        names = sorted(os.listdir(str(directory)))
    except OSError as e:
        raise ShareError("cannot read %s: %s" % (directory, e.strerror or type(e).__name__)) from None
    stale = [n for n in names if n in new_names and ((directory / n).is_symlink() or (directory / n).is_file())]
    if stale and not overwrite:
        raise ShareError("%s already exists (use --overwrite to replace it)" % (directory / stale[0]))

    def same_file(a: str, b: str) -> bool:
        try:
            return os.path.samestat(os.lstat(str(directory / a)), os.lstat(str(directory / b)))
        except OSError:
            return False

    clashes = _clashing_files(names, stale, new_names, lambda n: os.path.lexists(str(directory / n)), same_file)
    if clashes:
        raise ShareError("%s would be overwritten by a page of the same name; rename or remove it first"
                         % (directory / clashes[0]))
    return [_page_name(n) for n in stale]


def _clashing_files(
    names: Iterable[str],
    stale: Iterable[str],
    new_names: Set[str],
    lexists: Callable[[str], bool],
    same_file: Callable[[str, str], bool],
) -> List[str]:
    """The kept names (existing, not in `stale`) that writing one of `new_names` would overwrite.

    The filesystem decides what counts as the same name, not a guess about its rules: APFS and NTFS fold
    case and Unicode (``\u017ftale.md`` is ``stale.md``), ext4 does not. So a new name that is not replacing a
    stale file must not exist (`lexists`); the file in its way is found with `same_file`, or the new
    name is reported when it cannot be found. Names that differ only in ASCII case are refused too, even
    where the filesystem keeps them apart, so the folder stays safe to copy to a filesystem that folds.
    """
    stale_set = set(stale)
    kept = [n for n in names if n not in stale_set]
    clashes = [n for n in kept if n.lower() in new_names]
    for new in sorted(new_names - stale_set):
        if lexists(new):
            occupant = next((n for n in kept if n == new or same_file(n, new)), new)
            if occupant not in clashes:
                clashes.append(occupant)
    return clashes


def _write_text(path: Path, text: str) -> None:
    path.write_bytes(text.encode("utf-8"))  # bytes: no newline translation


def _install(target: Path, texts: Dict[str, str], stale: List[str]) -> None:
    """Write the files into `target`: all of them, or (on any error) none and the old ones back in place.

    The files are written to a staging folder inside `target` first. Only then are the stale files
    moved into the stage (a backup) and the new files moved out of it; if a move fails the moves
    made so far are undone, and a `target` created here is removed again. A name may be one in ``pages/``
    (`_page_name`); that folder is made when it is missing.
    """
    created = []  # type: List[Path]
    missing = target
    while not missing.exists():
        created.append(missing)
        missing = missing.parent
    stage = target / (STAGE_PREFIX + uuid.uuid4().hex[:12])
    backed_up = []  # type: List[str]
    installed = []  # type: List[str]
    try:
        target.mkdir(parents=True, exist_ok=True)
        (stage / "new").mkdir(parents=True)
        (stage / "old").mkdir()
        if any("/" in name for name in texts):
            (stage / "new" / pages.PAGES_DIR).mkdir()
            (stage / "old" / pages.PAGES_DIR).mkdir()
            if not os.path.lexists(str(target / pages.PAGES_DIR)):
                (target / pages.PAGES_DIR).mkdir()
                created.insert(0, target / pages.PAGES_DIR)  # the deepest one: the first to go again
        for name, text in texts.items():
            _write_text(stage / "new" / name, text)
        for name in stale:
            os.replace(str(target / name), str(stage / "old" / name))
            backed_up.append(name)
        for name in texts:
            if os.path.lexists(str(target / name)):  # the stale files are gone by now: this one is not ours
                raise FileExistsError(errno.EEXIST, "a file with that name exists", name)
            os.replace(str(stage / "new" / name), str(target / name))
            installed.append(name)
    except OSError as e:
        for name in installed:
            (target / name).unlink(missing_ok=True)
        unrestored = []  # type: List[str]
        for name in backed_up:
            try:
                os.replace(str(stage / "old" / name), str(target / name))
            except OSError:
                unrestored.append(name)
        if unrestored:  # keep the stage: it holds the only copy
            raise ShareError("cannot write %s, and could not put back %s; the originals are in %s"
                             % (target, ", ".join(unrestored), stage / "old")) from None
        shutil.rmtree(str(stage), ignore_errors=True)
        for path in created:  # the folders this call made, deepest first; only if empty
            try:
                path.rmdir()
            except OSError:
                break
        raise ShareError("cannot write %s: %s (nothing was changed)"
                         % (target, e.strerror or type(e).__name__)) from None
    shutil.rmtree(str(stage), ignore_errors=True)
