"""The full page of an idea: a write-up that Claude keeps in ``<folder>/pages/<id>.html``, with the work log below it.

The file holds only the body of the write-up (its first line says when it was written). Everything around it is built
here on every request: the head and the styles, the path and the title above it, and below it the Work log and the
dated History, so those never go stale. An idea without a write-up has a page too: its summary and its own sections.

The folder can come from somebody else's repository, so the body is never passed on as it is. `clean_body` keeps a
fixed list of tags and attributes, drops whatever can run, load or cover something, and closes what was left open, so
a page cannot swallow the work log below it. The server also sends a policy that blocks scripts and every request
(`server.PAGE_POLICY`), and every page carries one in its head, above the write-up: those hold even where this does
not.
What `page_problems` prints goes to Claude, so it names only tags and attributes from fixed lists, never file text.
"""
import html
import os
import re
import stat
from datetime import datetime
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

from ideamap_lib import safeio
from ideamap_lib.card import split_work_log
from ideamap_lib.nodes import SLUG_RE, Node, normalize_newlines

PAGES_DIR = "pages"
MAX_PAGE = 512 * 1024  # bytes of a write-up: a longer file is not shown
MAX_ID_LEN = 64
MAX_LOG_ENTRIES = 1000  # dated entries on one page, the newest
STAMP_BYTES = 64  # enough of the start of a file for its first line
STAMP_FORMAT = "%Y-%m-%dT%H:%M:%S"
_STAMP_RE = re.compile(r"\A<!-- written ([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}) -->[ \t]*(?:\r?\n|\Z)")
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
NO_PAGE = "no page yet"  # what `page_problems` gives for an idea without a write-up

# the <h2> headings a write-up must have, by kind (`skills/ideamap/page-guide.md` says what goes under each)
PAGE_SECTIONS = {
    "option": ("In short", "Problem", "Symbols and terms", "How it works", "What we know", "For and against",
               "How to test it", "Risks and open questions", "References"),
    "question": ("In short", "Decision needed", "Symbols and terms", "The options compared", "What we know",
                 "How to decide", "Risks and open questions", "References"),
    "topic": ("In short", "Problem", "Symbols and terms", "How the ideas fit together", "What we know",
              "Open questions", "References"),
}


class PageError(ValueError):
    """A write-up that is there but cannot be shown: not a regular file, or too big. The message is fixed words."""


# -- reading --


def _pages_dir(folder) -> Optional[str]:
    """``<folder>/pages`` when it is a real directory, None when there is none; `PageError` for a link or a file."""
    path = os.path.join(os.fspath(folder), PAGES_DIR)
    try:
        mode = os.lstat(path).st_mode
    except OSError:
        return None
    if not stat.S_ISDIR(mode):  # lstat: a symlink to a folder is not one
        raise PageError("pages is not a real folder (a symlink or a file)")
    return path


def _split_stamp(text: str) -> Tuple[str, str]:
    """``(the time in the first line, the rest)``; ``("", text)`` when the first line is not a stamp with a real date."""
    match = _STAMP_RE.match(text)
    if match is None or _parse_stamp(match.group(1)) is None:
        return "", text
    return match.group(1), text[match.end():]


def _parse_stamp(written: str) -> Optional[datetime]:
    try:
        return datetime.strptime(written, STAMP_FORMAT)
    except ValueError:
        return None


def is_stamp(written: str) -> bool:
    """Whether `written` can stand in the first line of a page."""
    return bool(written) and _split_stamp("<!-- written %s -->" % written)[0] == written


def read_page(folder, node_id: str) -> Optional[Tuple[str, str]]:
    """``(when it was written, the body as it is in the file)`` of an idea's write-up, or None when there is none.

    The time is ``""`` when the first line does not say. Raises `PageError` for a file that must not be read (a
    symlink, a named pipe, a ``pages`` that is a link) or is over `MAX_PAGE`.
    """
    if len(node_id) > MAX_ID_LEN or not SLUG_RE.match(node_id):
        return None
    directory = _pages_dir(folder)
    if directory is None:
        return None
    try:
        data = safeio.read_regular(os.path.join(directory, node_id + ".html"), MAX_PAGE + 1)
    except FileNotFoundError:
        return None
    except safeio.UnsafeFileError:
        raise PageError("not a regular file") from None
    except OSError:
        raise PageError("no permission, or a disk error") from None
    if len(data) > MAX_PAGE:
        raise PageError("over %d KiB" % (MAX_PAGE // 1024))
    return _split_stamp(data.decode("utf-8-sig", "replace"))


def list_pages(folder, ids: Iterable[str]) -> Dict[str, str]:
    """When each of `ids` that has a write-up was written (``""`` when the file does not say).

    The app polls this, so only the directory and the first bytes of each page are read. Whatever cannot be read is
    left out.
    """
    try:
        directory = _pages_dir(folder)
        names = set(os.listdir(directory)) if directory is not None else set()
    except (PageError, OSError):
        return {}
    found = {}
    for node_id in ids:
        if node_id + ".html" in names:
            try:
                start = safeio.read_regular(os.path.join(directory, node_id + ".html"), STAMP_BYTES)
            except OSError:
                continue
            found[node_id] = _split_stamp(start.decode("utf-8-sig", "replace"))[0]
    return found


# -- cleaning a body --

_HTML_TAGS = frozenset(
    "a abbr b blockquote br caption cite code col colgroup dd details div dl dt em figcaption figure h2 h3 h4 hr i img "
    "kbd li mark ol p pre q s section small span strong sub summary sup table tbody td tfoot th thead time tr u ul "
    "var".split())
_SVG_TAGS = frozenset(
    "svg g path rect circle ellipse line polyline polygon text tspan defs marker title desc use lineargradient "
    "radialgradient stop clippath pattern symbol".split())
_MATH_TAGS = frozenset(
    "math mrow mi mn mo ms mtext mspace msup msub msubsup munder mover munderover mmultiscripts mprescripts mfrac "
    "msqrt mroot mtable mtr mtd mstyle mpadded mphantom menclose semantics annotation".split())
_TAGS = {"html": _HTML_TAGS, "svg": _SVG_TAGS, "math": _MATH_TAGS}
_ALL_TAGS = _HTML_TAGS | _SVG_TAGS | _MATH_TAGS
_VOID = frozenset(("br", "hr", "img", "col"))
# a browser reads tags inside most of these as HTML again, where "<path/>" stays open and swallows what follows
_TEXT_ONLY = frozenset(("title", "desc", "mi", "mn", "mo", "ms", "mtext", "annotation"))
# what is inside these is not markup: it goes with the tag, up to its end tag
_RAW = frozenset(("script", "style", "textarea", "title", "iframe", "xmp", "noembed", "noframes"))
# names that may be printed besides the allowed ones; any other is "an unknown tag" or "an unknown attribute"
_NAMED_TAGS = _ALL_TAGS | _RAW | frozenset(
    "html head body main header footer nav article aside meta link base form input button select option label object "
    "embed applet frame frameset template slot plaintext noscript audio video source track picture canvas dialog "
    "foreignobject image animate set filter mask h1 h5 h6 center font address".split())
_NAMED_ATTRS = frozenset(
    "style src srcset href xlink:href action formaction background poster data hidden target onclick onload onerror "
    "onmouseover onfocus onbegin ontoggle contenteditable tabindex name align valign bgcolor border cellpadding "
    "cellspacing filter mask".split())

_GLOBAL_ATTRS = frozenset("class id title lang dir role".split())
_HTML_ATTRS = {
    "a": {"href"}, "img": {"src", "alt", "width", "height"}, "td": {"colspan", "rowspan", "headers"},
    "th": {"colspan", "rowspan", "headers", "scope"}, "col": {"span"}, "colgroup": {"span"},
    "ol": {"start", "type", "reversed"}, "li": {"value"}, "time": {"datetime"}, "details": {"open"},
}
_SVG_ATTRS = frozenset(
    "x y x1 y1 x2 y2 cx cy r rx ry dx dy d points width height viewbox preserveaspectratio transform rotate fill "
    "fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap "
    "stroke-linejoin stroke-miterlimit opacity color marker-start marker-mid marker-end refx refy markerwidth "
    "markerheight markerunits orient offset stop-color stop-opacity gradientunits gradienttransform spreadmethod fx fy "
    "patternunits patterncontentunits patterntransform clip-path clip-rule clippathunits text-anchor "
    "dominant-baseline alignment-baseline baseline-shift font-size font-weight font-style font-family letter-spacing "
    "textlength lengthadjust pathlength vector-effect paint-order xmlns focusable".split())
_MATH_ATTRS = frozenset(
    "display displaystyle scriptlevel mathvariant mathsize mathcolor stretchy fence separator lspace rspace accent "
    "accentunder linethickness columnalign rowalign columnspacing rowspacing columnlines rowlines frame columnspan "
    "rowspan width height depth voffset largeop movablelimits minsize maxsize symmetric form notation encoding "
    "xmlns".split())
_STYLE_PROPERTIES = frozenset(
    "fill fill-opacity stroke stroke-width stroke-opacity stroke-dasharray stroke-linecap stroke-linejoin opacity "
    "color font-size font-weight font-style text-anchor text-align".split())
_STYLE_VALUE_RE = re.compile(r"\A(?:url\(#[A-Za-z][\w.-]*\)|var\(--[a-z-]+\)|[\w#%., -]+|rgba?\([0-9., %]+\))\Z")
_LOCAL_URL_RE = re.compile(r"\Aurl\(#[A-Za-z][\w.-]*\)\Z")
_LINK_RE = re.compile(r"\A(?:https?://|mailto:)[^\s\x00-\x1f]+\Z", re.IGNORECASE)
_FRAGMENT_RE = re.compile(r"\A#[A-Za-z][\w.:-]*\Z")
_PAGE_LINK_RE = re.compile(r"\A/page/[a-z0-9-]{1,64}\Z")
_IMAGE_RE = re.compile(r"\Adata:image/(?:png|jpeg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]*\Z")

_SPACE = " \t\n\f\r"
_TAG_NAME_RE = re.compile(r"[a-zA-Z][^ \t\n\f\r/>]*")
_SKIP_RE = re.compile(r"[ \t\n\f\r/]*")
_ATTR_NAME_RE = re.compile(r"=?[^ \t\n\f\r/>=]*")
_EQUALS_RE = re.compile(r"[ \t\n\f\r]*=[ \t\n\f\r]*")
_UNQUOTED_RE = re.compile(r"[^ \t\n\f\r>]*")
_MTEXT_EDGE_RE = re.compile(r"(?i)<mtext\b[^<>]*>[ \t\n\f\r]|<mtext\b[^<>]*>[^<]*(?<=[ \t\n\f\r])</mtext")
_BARE_AMP_RE = re.compile(r"&(?!(?:[a-zA-Z][a-zA-Z0-9]{1,31}|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});)")


def clean_body(text: str) -> Tuple[str, List[str]]:
    """`text` as balanced HTML that runs and loads nothing, and what was wrong with it (each problem once).

    Allowed tags and attributes come back as they were written, everything else is dropped: of a tag that is not
    allowed the text inside stays, except where that text is code (`_RAW`). A drawing holds only SVG and an equation
    only MathML, since a browser ends either at the first other tag. Comments go without a word.
    """
    text = text.replace("\x00", "")
    out = []  # type: List[str]
    problems = {}  # type: Dict[str, None]  # a dict keeps the order
    stack = []  # type: List[Tuple[str, str, str]]  # (name, name as written, "html", "svg" or "math" inside it)
    is_open = {}  # type: Dict[str, int]  # how often each name is on the stack: a stray end tag costs one lookup

    def close() -> str:
        name, written, _ = stack.pop()
        is_open[name] -= 1
        out.append("</%s>" % written)
        return name

    at, size = 0, len(text)
    while at < size:
        start = text.find("<", at)
        if start < 0:
            start = size
        out.append(_escape_text(text[at:start]))
        if start == size:
            break
        following = text[start + 1:start + 2]
        if text.startswith("<!--", start):
            end = text.find("-->", start + 4)
            if end < 0:
                problems["a comment is not closed"] = None
                break
            at = end + 3
        elif following.isalpha() and following.isascii():
            tag = _read_tag(text, start + 1)
            if tag is None:
                problems["a tag is not closed"] = None
                break
            written, attrs, self_closing, at = tag
            name = written.lower()
            inside = stack[-1][2] if stack else "html"
            problem = _tag_problem(name, inside, stack[-1][0] if stack else "")
            if problem is not None:
                problems[problem] = None
                if name in _RAW and inside == "html":
                    at = _after_raw(text, name, at)
                continue
            space = name if name in ("svg", "math") else inside
            kept = _clean_attrs(name, space, attrs, problems)
            closed = self_closing and space != "html"  # in HTML the slash means nothing: the tag is open
            slash = "/" if closed or (self_closing and name in _VOID) else ""
            out.append("<%s%s%s>" % (written, kept, slash))
            if not closed and name not in _VOID:
                stack.append((name, written, space))
                is_open[name] = is_open.get(name, 0) + 1
        elif following == "/" or following == "!" or following == "?":
            end = text.find(">", start)
            if end < 0:
                problems["a tag is not closed"] = None
                break
            at = end + 1
            match = _TAG_NAME_RE.match(text, start + 2) if following == "/" else None
            if match is None:  # a doctype, "<?php ?>", "</>": a browser reads these as comments
                continue
            name = match.group().lower()
            if not is_open.get(name):
                if name in _ALL_TAGS:
                    problems["</%s> closes nothing" % name] = None
                continue
            while stack[-1][0] != name:
                problems["<%s> is not closed" % stack[-1][0]] = None
                close()
            close()
        else:  # "a < b"
            out.append("&lt;")
            at = start + 1
    while stack:
        problems["<%s> is not closed" % stack[-1][0]] = None
        close()
    return "".join(out), list(problems)


def _escape_text(text: str) -> str:
    return _BARE_AMP_RE.sub("&amp;", text)


def _tag_problem(name: str, inside: str, parent: str) -> Optional[str]:
    """Why the tag `name` cannot stand where it is, or None. `inside` is the language there, `parent` the open tag."""
    if name not in _ALL_TAGS:
        return "<%s> is not allowed" % name if name in _NAMED_TAGS else "an unknown tag is not allowed"
    if parent in _TEXT_ONLY:
        return "<%s> is not allowed in <%s>" % (name, parent)
    if name in _TAGS[inside] or (inside == "html" and name in ("svg", "math")):
        return None
    if inside != "html":
        return "<%s> is not allowed in <%s>" % (name, inside)
    return "<%s> is only allowed in <%s>" % (name, "svg" if name in _SVG_TAGS else "math")


def _read_tag(text: str, at: int) -> Optional[Tuple[str, List[Tuple[str, str]], bool, int]]:
    """The start tag whose name starts at `at`: ``(name, attributes, whether it ends in "/>", where the text goes on)``.

    None when the text ends before the tag does. Every character is looked at a fixed number of times.
    """
    match = _TAG_NAME_RE.match(text, at)
    if match is None:
        return None
    name, at, size = match.group(), match.end(), len(text)
    attrs = []  # type: List[Tuple[str, str]]
    while True:
        at = _SKIP_RE.match(text, at).end()
        if at >= size:
            return None
        if text[at] == ">":
            return name, attrs, text[at - 1] == "/", at + 1
        match = _ATTR_NAME_RE.match(text, at)
        attr, at, value = match.group(), match.end(), ""
        equals = _EQUALS_RE.match(text, at)
        if equals is not None:
            at = equals.end()
            if text[at:at + 1] in ('"', "'"):
                end = text.find(text[at], at + 1)
                if end < 0:
                    return None
                value, at = text[at + 1:end], end + 1
            else:
                match = _UNQUOTED_RE.match(text, at)
                value, at = match.group(), match.end()
                if text[at:at + 1] == ">" and value.endswith("/"):  # "<a href=x/>": the slash is part of the value
                    attrs.append((attr, value))
                    return name, attrs, False, at + 1
        attrs.append((attr, value))


def _after_raw(text: str, name: str, at: int) -> int:
    """Where the text goes on after the content of a `_RAW` tag: behind its end tag, or at the end without one."""
    match = re.compile("</%s(?=[ \\t\\n\\f\\r/>])" % name, re.IGNORECASE).search(text, at)
    if match is None:
        return len(text)
    end = text.find(">", match.end())
    return len(text) if end < 0 else end + 1


def _clean_attrs(name: str, space: str, attrs: List[Tuple[str, str]], problems: Dict[str, None]) -> str:
    """The attributes of a tag that may stay, as they go into it; the others are added to `problems`."""
    allowed = {"html": _HTML_ATTRS.get(name, ()), "svg": _SVG_ATTRS, "math": _MATH_ATTRS}[space]
    out, seen = [], set()
    for written, value in attrs:
        attr = written.lower()
        if attr in seen:  # a browser takes the first
            continue
        seen.add(attr)
        value = _escape_text(value).replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")
        plain = html.unescape(value)  # what a browser sees; every reference left in it is a short one
        if attr == "href" and name == "a":
            ok = bool(_LINK_RE.match(plain) or _FRAGMENT_RE.match(plain) or _PAGE_LINK_RE.match(plain))
        elif attr == "href" and name == "use":
            ok = bool(_FRAGMENT_RE.match(plain))
        elif attr == "src":
            ok = name == "img" and bool(_IMAGE_RE.match(plain))
        elif attr == "style":
            ok = _style_is_plain(plain)
        elif attr in allowed:
            ok = space != "svg" or "url(" not in plain.lower() or bool(_LOCAL_URL_RE.match(plain))
        else:
            ok = attr in _GLOBAL_ATTRS or re.match(r"\Aaria-[a-z]{1,20}\Z", attr) is not None
        if ok:
            out.append(' %s="%s"' % (written, value))
        else:
            named = attr in _NAMED_ATTRS or attr in _SVG_ATTRS or attr in _MATH_ATTRS
            problems["%s on <%s> is not allowed" % (attr if named else "an unknown attribute", name)] = None
    return "".join(out)


def _style_is_plain(style: str) -> bool:
    """Whether a ``style`` only sets colours, lines and text (nothing that loads, moves, hides or covers)."""
    for declaration in style.split(";"):
        if declaration.strip():
            name, colon, value = declaration.partition(":")
            if not colon or name.strip().lower() not in _STYLE_PROPERTIES or not _STYLE_VALUE_RE.match(value.strip()):
                return False
    return True


# -- building the page --

_STYLE = """
:root {
  color-scheme: light dark;
  --bg: #fff; --fg: #1f2328; --muted: #5d6570; --rule: #d9dce1; --soft: #f5f6f8; --accent: #1d4ed8;
  --accent-soft: #e6edfd; --good: #15803d; --good-soft: #e3f5e9; --warn: #a64b06; --warn-soft: #fdf1d8;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #17191c; --fg: #e4e6ea; --muted: #a2a9b3; --rule: #383d45; --soft: #20242a; --accent: #7fb2ff;
    --accent-soft: #1b2b47; --good: #5fcf88; --good-soft: #17301f; --warn: #f3b450; --warn-soft: #38290f;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 17px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 2.5rem 1.25rem 5rem; overflow-wrap: break-word; }
h1 { margin: .25rem 0 .4rem; font-size: 2rem; line-height: 1.2; letter-spacing: -.01em; text-wrap: balance; }
h2 { margin: 2.6rem 0 .6rem; font-size: 1.3rem; line-height: 1.3; }
h3 { margin: 1.6rem 0 .4rem; font-size: 1.05rem; line-height: 1.35; }
h4 { margin: 1.2rem 0 .3rem; font-size: 1rem; }
p, ul, ol, dl, table, pre, blockquote, details { margin: 0 0 1rem; }
summary { cursor: pointer; }
ul, ol { padding-left: 1.4rem; }
li { margin: .25rem 0; }
a { color: var(--accent); text-underline-offset: .15em; }
code, pre, kbd { font: .88em/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
code { padding: .1em .3em; border-radius: 4px; background: var(--soft); }
pre { padding: .8rem 1rem; border-radius: 8px; background: var(--soft); overflow-x: auto; }
pre code { padding: 0; background: none; }
blockquote { padding-left: 1rem; border-left: 3px solid var(--rule); color: var(--muted); }
dt { font-weight: 600; }
dd { margin: 0 0 .5rem 1.2rem; }
table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; font-size: .94rem; }
th, td { padding: .45rem .9rem .45rem 0; border-bottom: 1px solid var(--rule); text-align: left; vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
figure { margin: 1.5rem 0; padding: 1.1rem; border: 1px solid var(--rule); border-radius: 10px; }
figure svg, figure img { display: block; max-width: 100%; height: auto; margin: 0 auto; }
figcaption { margin-top: .8rem; color: var(--muted); font-size: .92rem; text-align: center; }
svg { overflow: hidden; fill: none; stroke: none; }
svg text { fill: var(--fg); font: 14px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; text-anchor: middle; }
svg .small { font-size: 12px; fill: var(--muted); }
svg .left { text-anchor: start; }
svg .box { fill: var(--soft); stroke: var(--muted); stroke-width: 1.5; }
svg .box.accent { fill: var(--accent-soft); stroke: var(--accent); }
svg .box.good { fill: var(--good-soft); stroke: var(--good); }
svg .box.warn { fill: var(--warn-soft); stroke: var(--warn); }
svg .line, svg .arrow, svg .axis { stroke: var(--muted); stroke-width: 1.5; }
svg .arrow { marker-end: url(#arrow); }
svg .dashed { stroke-dasharray: 5 4; }
svg .curve { stroke: var(--accent); stroke-width: 2.5; }
svg .curve.second { stroke: var(--warn); }
svg .dot { fill: var(--accent); }
#arrow path { fill: var(--muted); }
math { font-size: 1.08em; }
.eq { padding: .2rem 0; overflow-x: auto; overflow-y: hidden; text-align: center; }
.path { color: var(--muted); font-size: .9rem; }
.path a { color: inherit; }
.meta { margin: 0; color: var(--muted); font-size: .9rem; }
.lead { margin-top: 1.2rem; font-size: 1.12rem; }
.note { padding: .7rem 1rem; border-radius: 8px; background: var(--soft); color: var(--muted); font-size: .94rem; }
.key { padding: .8rem 1rem; border-radius: 8px; background: var(--accent-soft); }
.tag { padding: .1em .55em; border-radius: 1em; background: var(--soft); color: var(--muted); font-size: .78em; font-weight: 600; white-space: nowrap; }
.tag.observed { background: var(--good-soft); color: var(--good); }
.tag.hypothesis { background: var(--warn-soft); color: var(--warn); }
.tag.proposal { background: var(--accent-soft); color: var(--accent); }
.worklog { margin-top: 4rem; border-top: 2px solid var(--rule); }
.entries { padding: 0; list-style: none; font-size: .94rem; }
.entries li { margin: 0; padding: .6rem 0; border-top: 1px solid var(--rule); }
.entries time, .entries code { padding: 0; background: none; color: var(--muted); font-size: .85rem; }
.entries time { margin-right: .4rem; font-variant-numeric: tabular-nums; }
@media print {
  :root { color-scheme: light; --bg: #fff; --fg: #000; --muted: #444; --rule: #bbb; --soft: #f3f3f3; --accent: #1d4ed8;
    --accent-soft: #e6edfd; --good: #15803d; --good-soft: #e3f5e9; --warn: #a64b06; --warn-soft: #fdf1d8; }
  body { font-size: 11pt; }
  main { max-width: none; padding: 0; }
  h2, h3 { break-after: avoid; }
  figure, tr, .entries li { break-inside: avoid; }
  .eq, pre, table { overflow: visible; }
  pre { white-space: pre-wrap; }
  details::details-content { content-visibility: visible; block-size: auto; }
}
"""
_META_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"
_ARROW = ('<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><marker id="arrow" '
          'viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
          '<path d="M0 0 L10 5 L0 10 z"/></marker></defs></svg>')
_KINDS = {"topic": "Topic", "question": "Question", "option": "Option"}


def page_parts(folder, node: Node, nodes: List[Node], links: bool = True) -> Tuple[str, str, str]:
    """The page of `node` in three parts that make one document when joined: ``(top, write-up, bottom)``.

    The middle part is the cleaned write-up, or ``""`` without one; the top then goes on with the summary and the
    idea's own sections. Without `links` the ideas above this one are named, not linked (a shared file).
    """
    from ideamap_lib import history  # imported here: it brings in subprocess

    entries, total = history.read_entries(folder, node.id, MAX_LOG_ENTRIES)
    work_log, details = split_work_log(node.details)
    written, body, problem = "", "", ""
    try:
        page = read_page(folder, node.id)
        if page is not None:
            written, body = page[0], clean_body(page[1])[0]
    except PageError as e:
        page, problem = None, str(e)
    top = [_head(node.title), "<main>\n<header>\n", _path_line(node, nodes, links),
           "<h1>%s</h1>\n" % html.escape(node.title or node.id),
           '<p class="meta">%s</p>\n</header>\n' % html.escape(_meta_line(node, written, entries))]
    if page is None:
        if node.summary:
            top.append('<p class="lead">%s</p>\n' % _inline(node.summary))
        if problem:
            note = "The write-up of this idea can’t be read (%s). Below is the idea’s own text." % problem
        else:
            note = ("This idea has no full write-up yet. Below is its own text. For one, press “Ask Claude to write it "
                    "up” in the map.")
        top.append('<p class="note">%s</p>\n%s' % (html.escape(note), render_text(details)))
    return "".join(top), body, "\n%s</main>\n</body>\n</html>\n" % _work_log(work_log, entries, total)


def shared_page(folder, node: Node, nodes: List[Node]) -> Optional[Dict[str, str]]:
    """The page of `node` as an exported map carries it, or None without a write-up (`PageError` as `read_page`).

    ``written`` and ``body`` are what `import` puts back into a file; ``top`` + ``body`` + ``bottom`` is the document
    the shared map opens.
    """
    page = read_page(folder, node.id)
    if page is None:
        return None
    top, body, bottom = page_parts(folder, node, nodes, links=False)
    return {"written": page[0], "top": top, "body": body, "bottom": bottom}


def page_file_text(written: str, body: str) -> str:
    """The text of ``pages/<id>.html`` for an imported write-up, cleaned: the exported file is somebody else's."""
    return ("<!-- written %s -->\n" % written if written else "") + clean_body(body)[0]


def _head(title: str) -> str:
    return ('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
            '<meta http-equiv="Content-Security-Policy" content="%s">\n'
            '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
            '<meta name="referrer" content="no-referrer">\n<title>%s</title>\n<style>%s</style>\n</head>\n<body>\n%s\n'
            % (_META_POLICY, html.escape(title), _STYLE, _ARROW))


def _path_line(node: Node, nodes: List[Node], links: bool) -> str:
    """The ideas above this one, from the topic down; nothing for the topic itself."""
    by_id = {n.id: n for n in nodes}
    above, seen = [], {node.id}
    parent = by_id.get(node.parent)
    while parent is not None and parent.id not in seen:
        seen.add(parent.id)
        above.append(parent)
        parent = by_id.get(parent.parent)
    if not above:
        return ""
    shown = ['<a href="/page/%s">%s</a>' % (n.id, html.escape(n.title or n.id)) if links else html.escape(n.title or n.id)
             for n in reversed(above)]
    return '<nav class="path">%s</nav>\n' % " › ".join(shown)


def _meta_line(node: Node, written: str, entries: List[Dict[str, str]]) -> str:
    parts = [_KINDS.get(node.kind, "Idea")]
    if node.kind != "topic" and node.status:
        parts.append(node.status)
    when = _parse_stamp(written) if written else None
    if when is not None:
        text = "written %d %s %d" % (when.day, MONTHS[when.month - 1], when.year)
        since = sum(1 for e in entries if e["time"] > written[:16].replace("T", " "))
        if since:
            text += ", %d log %s since" % (since, "entry" if since == 1 else "entries")
        parts.append(text)
    return " · ".join(parts)


def _work_log(work_log: str, entries: List[Dict[str, str]], total: int) -> str:
    out = ['<section class="worklog">\n<h2>Work log</h2>\n']
    bullets = log_bullets(work_log)
    if bullets:
        items = "".join("<li>%s%s</li>" % ("<b>%s</b> " % html.escape(label) if label else "", _inline(text))
                        for label, text in bullets)
        out.append("<h3>What we know now</h3>\n<ul>%s</ul>\n" % items)
    if entries:
        out.append('<h3>Dated entries</h3>\n<ul class="entries">\n')
        for entry in entries:
            commit = "<code>%s</code> " % html.escape(entry["commit"]) if entry["commit"] else ""
            out.append("<li><time>%s</time> %s<div>%s</div></li>\n"
                       % (html.escape(entry["time"]), commit, _inline(entry["text"])))
        out.append("</ul>\n")
        if total > len(entries):
            out.append('<p class="note">%d older entries are not shown.</p>\n' % (total - len(entries)))
    if not bullets and not entries:
        out.append("<p>No work recorded yet.</p>\n")
    out.append("</section>\n")
    return "".join(out)


_LABEL_RE = re.compile(r"([A-Z][A-Za-z]*(?: [A-Za-z]+){0,3}(?: \([^()]{1,40}\))?:)[ \t]+(\S.*)\Z")
_ITEM_RE = re.compile(r"[ \t]*[-*][ \t]+(\S.*)\Z")


def log_bullets(text: str) -> List[Tuple[str, str]]:
    """A Work log as ``(label, text)`` bullets: what was learned first, the rest in the order of the file.

    A bullet starts at a label (``Tried:``, ``Dead ends:``, ``Learned (2):``), at a list item and after a blank line;
    any other line goes on with the bullet above it.
    """
    bullets = []  # type: List[Tuple[str, List[str]]]
    fresh = True
    for line in normalize_newlines(text).split("\n"):
        if not line.strip():
            fresh = True
            continue
        item = _ITEM_RE.match(line)
        content = item.group(1) if item else line.strip()
        label = _LABEL_RE.match(content)
        if label:
            bullets.append((label.group(1), [label.group(2).strip()]))
        elif item or fresh or not bullets:
            bullets.append(("", [content.strip()]))
        else:
            bullets[-1][1].append(content.strip())
        fresh = False
    joined = [(label, " ".join(lines)) for label, lines in bullets]
    return sorted(joined, key=lambda b: not b[0].startswith("Learned"))  # sorted() keeps the order within each half


_CODE_RE = re.compile(r"(`[^`\n]+`)")
_BOLD_RE = re.compile(r"\*\*(\S(?:[^*\n]*[^*\s])?)\*\*")


def _inline(text: str) -> str:
    """One paragraph of an idea's text, escaped, with ``code`` and ``**bold**`` shown as such."""
    parts = _CODE_RE.split(text)
    return "".join("<code>%s</code>" % html.escape(part[1:-1]) if i % 2 else _BOLD_RE.sub(r"<b>\1</b>", html.escape(part))
                   for i, part in enumerate(parts))


def render_text(text: str) -> str:
    """An idea's own text as HTML: headings, paragraphs, lists and fenced blocks; everything else is plain text."""
    out, paragraph, items, code = [], [], [], None  # type: List[str], List[str], List[str], Optional[List[str]]

    def flush() -> None:
        if paragraph:
            out.append("<p>%s</p>\n" % _inline(" ".join(paragraph)))
            del paragraph[:]
        if items:
            out.append("<ul>%s</ul>\n" % "".join("<li>%s</li>" % _inline(item) for item in items))
            del items[:]

    for line in normalize_newlines(text).split("\n"):
        if line.strip(" \t").startswith("```"):
            if code is None:
                flush()
                code = []
            else:
                out.append("<pre>%s</pre>\n" % html.escape("\n".join(code)))
                code = None
            continue
        if code is not None:
            code.append(line)
            continue
        item = _ITEM_RE.match(line)
        if not line.strip():
            flush()
        elif line.startswith("### ") or line.startswith("#### "):
            flush()
            level = 2 if line.startswith("### ") else 3
            out.append("<h%d>%s</h%d>\n" % (level, _inline(line.lstrip("#").strip()), level))
        elif item:
            if paragraph:
                flush()
            items.append(item.group(1).strip())
        elif items:
            items[-1] += " " + line.strip()
        else:
            if _LABEL_RE.match(line.strip()):  # "Against: ..." under "For: ..."
                flush()
            paragraph.append(line.strip())
    flush()
    if code:
        out.append("<pre>%s</pre>\n" % html.escape("\n".join(code)))
    return "".join(out)


# -- checking a write-up --

_H2_RE = re.compile(r"<h2[^>]*>(.*?)</h2>", re.IGNORECASE | re.DOTALL)
_ANY_TAG_RE = re.compile(r"<[^>]*>")


def page_problems(folder, node: Node) -> List[str]:
    """What is missing or wrong in the write-up of `node`, for Claude to fix; ``[NO_PAGE]`` without one."""
    try:
        page = read_page(folder, node.id)
    except PageError as e:
        return ["can't be read (%s)" % e]
    if page is None:
        return [NO_PAGE]
    written, text = page
    body, problems = clean_body(text)
    found = []
    if not written:
        found.append("the first line is not <!-- written YYYY-MM-DDTHH:MM:SS -->")
    headings = {" ".join(html.unescape(_ANY_TAG_RE.sub("", h)).split()).lower() for h in _H2_RE.findall(body)}
    missing = [s for s in PAGE_SECTIONS.get(node.kind, PAGE_SECTIONS["option"]) if s.lower() not in headings]
    if missing:
        found.append("missing sections: " + ", ".join(missing))
    figures = [f for f in re.split(r"(?i)<figure\b", body)[1:] if re.search(r"(?i)<svg\b", f)]
    if not figures:
        found.append("no diagram")
    elif any("<figcaption" not in f.lower() for f in figures):
        found.append("a diagram has no caption (<figcaption>)")
    if _MTEXT_EDGE_RE.search(body):
        found.append("a space at the edge of <mtext> is not shown (write &#160;)")
    return found + problems
