/* ideamap model: pure browser-side logic, no DOM and no network.
 *
 * A mirror of skills/ideamap/app/ideamap_lib/nodes.py (build_tree, descendants,
 * slugify_unique, clean_value, now_iso), needed because the standalone (shared-file)
 * mode has no server. Keep both sides in step: tests/js/model.test.js and
 * tests/test_nodes.py pin the same cases. missingSections mirrors card.py's missing_sections
 * (both are held to tests/fixtures/sections_cases.json), needsReview mirrors card.py's needs_review (both
 * are held to tests/fixtures/review_cases.json). The start-command helpers quote the
 * project path for the "Open in new terminal" / "Copy start command" actions. The map helpers
 * (detailLevel, wheelDelta, wrapText, fitView, placePeek and the zoom constants) are ui.js's layout math.
 *
 * Works as a plain <script src="model.js"> (window.IdeamapModel) and under Node
 * (module.exports). A node is {id, fields: {...}, details, notes, mtime?}.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.IdeamapModel = factory();
  }
}(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var ROOT_ID = "root";
  var SLUG_MAX_LEN = 48;
  var hasOwn = Object.prototype.hasOwnProperty;

  function field(node, key) {
    var value = node.fields && node.fields[key];
    return typeof value === "string" ? value : "";
  }

  // Own-property lookup, so an id such as "constructor" or "__proto__" is just an id.
  function kidsOf(tree, id) {
    var kids = tree && tree.children && hasOwn.call(tree.children, id) ? tree.children[id] : null;
    return Array.isArray(kids) ? kids : [];
  }

  /**
   * Build a true tree from declared parents. Orphans (missing, empty or self parent) and
   * one node per leftover cycle are attached to the root, after its regular children, and
   * listed in `orphans`. Siblings are ordered by (created, id). Never mutates `nodes`.
   * -> {root: "root"|null, children: {[id]: string[]}, orphans: string[]}
   */
  function buildTree(nodes) {
    // Maps, not objects: ids come from files and must not hit Object.prototype setters.
    var byId = new Map();
    (nodes || []).forEach(function (n) { byId.set(n.id, n); });
    if (!byId.has(ROOT_ID)) {
      return { root: null, children: {}, orphans: [] };
    }

    function before(a, b) {
      var ca = field(byId.get(a), "created");
      var cb = field(byId.get(b), "created");
      if (ca !== cb) return ca < cb ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    }

    var children = new Map();
    byId.forEach(function (_node, id) { children.set(id, []); });
    var orphanIds = [];
    byId.forEach(function (node, id) {
      if (id === ROOT_ID) return;
      var parent = field(node, "parent");
      if (byId.has(parent) && parent !== id) {
        children.get(parent).push(id);
      } else {
        orphanIds.push(id);
      }
    });
    children.forEach(function (kids) { kids.sort(before); });

    var orphans = [];
    var reachable = new Set();
    function markReachable(start) {
      var stack = [start];
      while (stack.length) {
        var current = stack.pop();
        if (!reachable.has(current)) {
          reachable.add(current);
          children.get(current).forEach(function (kid) { stack.push(kid); });
        }
      }
    }

    orphanIds.sort(before).forEach(function (id) {
      children.get(ROOT_ID).push(id);
      orphans.push(id);
    });
    markReachable(ROOT_ID);

    // What is still unreachable is cycles (plus their tails). Break each one at its smallest
    // (created, id) node, detaching that node from its declared parent. Reachability only
    // grows, so walking the ids in order picks the same breaker as "smallest unreachable".
    Array.from(byId.keys()).sort(before).forEach(function (id) {
      if (reachable.has(id)) return;
      var siblings = children.get(field(byId.get(id), "parent"));
      siblings.splice(siblings.indexOf(id), 1);
      children.get(ROOT_ID).push(id);
      orphans.push(id);
      markReachable(id);
    });

    var out = {};
    children.forEach(function (kids, id) {
      Object.defineProperty(out, id, { value: kids, enumerable: true, writable: true, configurable: true });
    });
    return { root: ROOT_ID, children: out, orphans: orphans };
  }

  /** All nodes below `id` in preorder, excluding `id` itself; loop-safe. */
  function descendants(tree, id) {
    var result = [];
    var visited = new Set([id]);
    var stack = kidsOf(tree, id).slice().reverse();
    while (stack.length) {
      var current = stack.pop();
      if (visited.has(current)) continue;
      visited.add(current);
      result.push(current);
      kidsOf(tree, current).slice().reverse().forEach(function (kid) { stack.push(kid); });
    }
    return result;
  }

  /* -- the readable map: zoom limits, detail levels, wrapping and placing (ui.js draws) -- */

  var ZOOM_MIN = 0.08;
  var ZOOM_MAX = 4;
  var FIT_MAX = 2.2;               // fit-to-view never zooms a small map in further than this
  var SELECT_SCALE = 1.6;          // "zoom to the selected idea" (F): a summary-level close-up
  var SUMMARY_SCALE = 1.1;         // from here cards show two lines of summary
  var NOTES_SCALE = 2.2;           // from here they also show the notes count and the incomplete mark

  /** Zoom scale -> how much of a node the map shows. */
  function detailLevel(k) {
    if (k < SUMMARY_SCALE) return "titles";
    if (k < NOTES_SCALE) return "summary";
    return "notes";
  }

  /**
   * The zoom step of a wheel event (d3.zoom's wheelDelta): d3's formula with a stronger pixel mode
   * (0.0035 per px instead of 0.002); line and page modes as d3, pinch (ctrlKey) ten times stronger.
   */
  function wheelDelta(event) {
    var dy = Number(event && event.deltaY) || 0;
    var mode = event && event.deltaMode;
    var unit = mode === 1 ? 0.05 : mode ? 1 : 0.0035;
    return dy ? -dy * unit * (event && event.ctrlKey ? 10 : 1) : 0;
  }

  var WRAP_MAX_LINES = 50;
  var WRAP_CHARS_PER_LINE = 200;   // code points considered per allowed line: a 1 MB text is cut first

  /** Code point arrays: never split inside a surrogate pair. */
  function joined(cps, from, to) {
    return cps.slice(from, to).join("");
  }

  /** The largest n in [lo, hi] with ok(n), given ok(lo) or lo is the floor; binary search. */
  function largest(lo, hi, ok) {
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (ok(mid)) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** `cps` cut so that it plus "…" fits `maxWidth` (just "…" when nothing does). */
  function withEllipsis(cps, maxWidth, measure) {
    var n = largest(0, cps.length, function (k) {
      return measure(joined(cps, 0, k).trimEnd() + "…") <= maxWidth;
    });
    return joined(cps, 0, n).trimEnd() + "…";
  }

  /** Where the greedy line starting at `pos` ends: after the last whole word that fits, else a hard break. */
  function lineEnd(cps, pos, maxWidth, measure) {
    var end = pos;
    var at = pos;
    while (at < cps.length) {
      var wordEnd = at;
      while (wordEnd < cps.length && cps[wordEnd] !== " ") wordEnd++;
      if (measure(joined(cps, pos, wordEnd)) > maxWidth) break;
      end = wordEnd;
      at = wordEnd + 1;
    }
    if (end > pos) return end;
    var firstWordEnd = pos;
    while (firstWordEnd < cps.length && cps[firstWordEnd] !== " ") firstWordEnd++;
    // at least one code point, so a box narrower than a character still moves on
    return pos + Math.max(1, largest(0, firstWordEnd - pos, function (k) {
      return measure(joined(cps, pos, pos + k)) <= maxWidth;
    }));
  }

  /**
   * `text` word-wrapped into at most `maxLines` lines of at most `maxWidth` (as `measure(string)`
   * reports widths). Whitespace runs count as one space; words wider than a line are broken at code
   * points (never inside a surrogate pair); the last line ends with "…" (counted in the width) when
   * text remains. Bounded: only the first maxLines * 200 code points are considered.
   * -> string[] ([] for empty or blank text)
   */
  function wrapText(text, maxWidth, measure, maxLines) {
    var limit = Math.min(Math.floor(maxLines) || 0, WRAP_MAX_LINES);
    if (typeof text !== "string" || limit < 1) return [];
    var trimmed = text.trim();
    var cap = limit * WRAP_CHARS_PER_LINE;
    var head = trimmed.slice(0, 2 * cap);
    if (/[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1); // the slice cut a surrogate pair in two
    var cps = Array.from(head.replace(/\s+/g, " "));
    var more = trimmed.length > head.length || cps.length > cap;
    cps = cps.slice(0, cap);
    while (cps.length && cps[cps.length - 1] === " ") cps.pop();
    var lines = [];
    var pos = 0;
    while (pos < cps.length) {
      if (lines.length === limit - 1) { // the last allowed line takes the rest, cut if need be
        var rest = cps.slice(pos);
        var fits = !more && measure(rest.join("")) <= maxWidth;
        lines.push(fits ? rest.join("") : withEllipsis(rest, maxWidth, measure));
        return lines;
      }
      var end = lineEnd(cps, pos, maxWidth, measure);
      lines.push(joined(cps, pos, end).trimEnd());
      pos = end < cps.length && cps[end] === " " ? end + 1 : end;
    }
    if (more && lines.length) lines.push(withEllipsis(Array.from(lines.pop()), maxWidth, measure));
    return lines;
  }

  /**
   * The zoom transform {x, y, k} that centres `box` ({x0, x1, y0, y1}, map units) in a `width` x
   * `height` view with `padding` px around it, at the largest scale that fits, at most `maxScale`
   * and at least `minScale`. -> null for an empty box or a view with no size.
   */
  function fitView(box, width, height, padding, maxScale, minScale) {
    var bw = box.x1 - box.x0;
    var bh = box.y1 - box.y0;
    if (!(width > 0 && height > 0 && bw >= 0 && bh >= 0 && isFinite(bw) && isFinite(bh))) return null;
    var k = Math.min(bw > 0 ? (width - 2 * padding) / bw : Infinity,
      bh > 0 ? (height - 2 * padding) / bh : Infinity, maxScale);
    k = Math.max(minScale, k);
    return { x: width / 2 - k * (box.x0 + box.x1) / 2, y: height / 2 - k * (box.y0 + box.y1) / 2, k: k };
  }

  /**
   * How to draw the selected card's peek at zoom `k` in a map `mapWidth` px wide -> {scale, width}.
   * On screen it shows at zoom clamp(k, minK, maxK): never smaller than at minK (readable zoomed out),
   * never larger than at maxK (zoomed in). `scale` is the extra factor on top of the map's zoom.
   * `width` (whole peek units) is opts.width, narrowed so that it takes at most maxShare of the map on
   * screen, but not below minWidth; a narrower peek wraps into more lines.
   */
  function peekLayout(k, mapWidth, opts) {
    var screen = clamp(k, opts.minK, opts.maxK);
    var width = opts.width;
    if (mapWidth > 0) width = Math.max(opts.minWidth, Math.min(width, Math.floor(opts.maxShare * mapWidth / screen)));
    return { scale: screen / k, width: width };
  }

  function clamp(value, lo, hi) {
    return Math.min(Math.max(value, lo), hi); // hi wins when lo > hi
  }

  /**
   * The top-left corner of the selected card's peek (size {w, h}) over its card ({x, y, w, h}), all in
   * map units: on the card's corner, moved into the visible area `view` ({x0, y0, x1, y1}) with
   * `margin` to spare where it can (the left/top edge wins in a view too small), but never so far that
   * it stops covering the card, or (a peek smaller than the card, zoomed in) that it leaves the card.
   */
  function placePeek(card, size, view, margin) {
    function axis(at, length, peekLength, lo, hi) {
      var v = Math.min(at, hi - margin - peekLength);
      v = Math.max(v, lo + margin);
      var other = at + length - peekLength; // the other end of where it still covers or stays on the card
      return clamp(v, Math.min(at, other), Math.max(at, other));
    }
    return {
      x: axis(card.x, card.w, size.w, view.x0, view.x1),
      y: axis(card.y, card.h, size.h, view.y0, view.y1)
    };
  }

  /** A unique file-safe id for `title`: ASCII lowercase words joined by "-", then "-2", "-3"... */
  function slugifyUnique(title, takenIds) {
    var ascii = String(title == null ? "" : title).normalize("NFKD").replace(/[^\x00-\x7f]/g, "");
    var slug = ascii.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    slug = slug.slice(0, SLUG_MAX_LEN).replace(/^-+|-+$/g, "") || "idea";
    var taken = new Set(takenIds || []);
    var candidate = slug;
    for (var n = 2; taken.has(candidate); n++) {
      candidate = slug + "-" + n;
    }
    return candidate;
  }

  /** Make a value safe for a one-line frontmatter entry. */
  function cleanValue(v) {
    return String(v == null ? "" : v).replace(/\r\n|\n|\r/g, " ").trim();
  }

  /** Local time, "YYYY-MM-DDTHH:MM:SS" (same as the Python now_iso). */
  function nowIso() {
    function pad(n) { return (n < 10 ? "0" : "") + n; }
    var d = new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
      "T" + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  }

  /**
   * The JSON for the <script type="application/json" id="ideamap-data"> block of an exported
   * file. Every "<" becomes the 6-character escape \u003c (JSON.parse decodes it), so the text
   * holds no "<" at all: it can neither close the tag ("</script>") nor open the HTML tokenizer's
   * "<!--" + "<script" double-escaped state that stops the real closing tag from closing it.
   */
  function dataBlockText(slug, nodes) {
    var json = JSON.stringify({
      format: 1,
      slug: slug,
      nodes: nodes.map(function (n) {
        return { id: n.id, fields: n.fields, details: n.details, notes: n.notes };
      })
    });
    return json.replace(/</g, "\\u003c");
  }

  /**
   * The ids from the root down to `id` (both included), or [] when `id` is not in the tree.
   * Loop-safe; reads tree.children by own property only.
   */
  function pathTo(tree, id) {
    if (!tree || typeof tree.root !== "string" || typeof id !== "string") return [];
    var parentOf = new Map([[tree.root, null]]);
    var stack = [tree.root];
    while (stack.length && !parentOf.has(id)) {
      var current = stack.pop();
      kidsOf(tree, current).forEach(function (kid) {
        if (typeof kid === "string" && !parentOf.has(kid)) {
          parentOf.set(kid, current);
          stack.push(kid);
        }
      });
    }
    if (!parentOf.has(id)) return [];
    var path = [];
    for (var at = id; at !== null; at = parentOf.get(at)) path.push(at);
    return path.reverse();
  }

  /* -- idea sections: a mirror of ideamap_lib/card.py (body_sections, missing_sections) --
   * Both sides must agree on tests/fixtures/sections_cases.json, so the matching never uses
   * Unicode-aware trim()/\s/toLowerCase(): only ASCII blanks are stripped and only A-Z lowercased.
   */

  var SECTION_REQUIRED = new Map([ // a Map: a kind such as "constructor" is not a lookup of Object.prototype
    ["option", ["Hypothesis", "For / Against", "Cheapest test"]],
    ["question", ["Decision needed", "Criteria"]],
    ["topic", ["Problem"]]
  ]);
  var FENCE = "```";

  function asciiStrip(text) {
    return text.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "");
  }

  function headingKey(heading) {
    return asciiStrip(heading).replace(/[A-Z]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) + 32); });
  }

  /**
   * The "### " sections of `details` in order (duplicates kept) -> [{heading, body}], both ASCII-stripped.
   * A heading is a line starting with exactly "### "; a line starting with ``` (after ASCII blanks)
   * opens or closes a fence, and nothing inside a fence is a heading. Text before the first heading is ignored.
   */
  function sectionsOf(details) {
    var sections = [];
    var current = null;
    var fenced = false;
    String(typeof details === "string" ? details : "").replace(/\r\n?/g, "\n").split("\n").forEach(function (line) {
      if (line.replace(/^[ \t\n\r\f\v]+/, "").indexOf(FENCE) === 0) {
        fenced = !fenced;
      } else if (!fenced && line.indexOf("### ") === 0) {
        current = { heading: asciiStrip(line.slice(4)), lines: [] };
        sections.push(current);
        return;
      }
      if (current) current.lines.push(line);
    });
    return sections.map(function (s) { return { heading: s.heading, body: asciiStrip(s.lines.join("\n")) }; });
  }

  function nodeDetails(node) {
    return node && typeof node.details === "string" ? node.details : "";
  }

  /** Whether the idea uses the template at all (has at least one "### " section). */
  function hasTemplateSections(node) {
    return sectionsOf(nodeDetails(node)).length > 0;
  }

  /** The required sections of the idea's kind that are absent or empty, in order (as card.missing_sections). */
  function missingSections(node) {
    var fields = node && node.fields;
    var kind = fields && typeof fields === "object" && hasOwn.call(fields, "kind") ? fields.kind : "";
    var required = typeof kind === "string" && SECTION_REQUIRED.has(kind) ? SECTION_REQUIRED.get(kind) : [];
    if (!required.length) return [];
    var filled = new Set();
    sectionsOf(nodeDetails(node)).forEach(function (s) {
      if (s.body !== "") filled.add(headingKey(s.heading));
    });
    return required.filter(function (heading) { return !filled.has(headingKey(heading)); });
  }

  /**
   * What the map flags as incomplete: the missing sections of an idea that started the template (has
   * at least one "### " section), else []. An unstructured idea (every v1 idea) is never flagged.
   */
  function incompleteSections(node) {
    return hasTemplateSections(node) ? missingSections(node) : [];
  }

  /* -- review aids: a mirror of ideamap_lib/card.py (needs_review); both are held to
   * tests/fixtures/review_cases.json --
   * `reviewed` (optional) is when the user last looked at an idea, as local "YYYY-MM-DDTHH:MM:SS" (like
   * `created`); the app sets it, Claude never does. The root's `reviewed` is the brainstorm's baseline
   * ("Mark all reviewed"): everything that existed and was unchanged then counts as reviewed. A map whose
   * root has no `reviewed` never flags an idea that lacks its own, so an older map is not flagged wholesale.
   */

  var REVIEW_TOLERANCE_MS = 5000; // a save writes `reviewed` (whole seconds) just before the file's mtime
  var STAMP_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]$/;

  var STAMP_YEARS = [1970, 9998]; // as card.py: the years datetime.timestamp() converts wherever naive local times do (not Windows east of UTC early on 1970-01-01)

  /**
   * The local time of a "YYYY-MM-DDTHH:MM:SS" stamp in ms, or NaN for anything else: a day that does not
   * exist, or a year outside 1970..9998.
   */
  function reviewStampMs(value) {
    var m = typeof value === "string" ? STAMP_RE.exec(value) : null;
    if (!m || Number(m[1]) < STAMP_YEARS[0] || Number(m[1]) > STAMP_YEARS[1]) return NaN;
    var ms = Date.parse(value); // a date-time without an offset is local time
    var d = new Date(ms);
    if (!isFinite(ms) || d.getFullYear() !== Number(m[1]) || d.getMonth() + 1 !== Number(m[2]) || d.getDate() !== Number(m[3])) {
      return NaN; // Date.parse rolls 2026-02-31 over into March
    }
    return ms;
  }

  function ownField(node, key) {
    var fields = node && typeof node === "object" ? node.fields : null;
    if (!fields || typeof fields !== "object" || !hasOwn.call(fields, key)) return "";
    return typeof fields[key] === "string" ? fields[key] : "";
  }

  /** The file time of `node` in ms, or NaN when it has none (a shared file's memory store). */
  function fileMs(node) {
    var mtime = node && typeof node === "object" ? node.mtime : undefined;
    return typeof mtime === "number" && isFinite(mtime) && mtime > 0 ? mtime * 1000 : NaN;
  }

  /**
   * Whether the user should look at `node` again: it changed or appeared since they last reviewed it.
   *  (a) Its file changed (server mode: `node.mtime`, epoch seconds) more than 5 s after the later of its own
   *      `reviewed` and the root's `reviewed`.
   *  (b) It has no `reviewed` of its own and was `created` after the root's `reviewed` (this works without
   *      file times, so in a shared file too).
   * A `reviewed` that is present but not a valid stamp never flags its idea; an invalid root `reviewed` is
   * no baseline. `root` is the root node (`node` itself for the root). `nowMs` is part of the planned
   * interface; no rule depends on the clock, so it is not read.
   */
  function needsReview(node, root, nowMs) {
    if (!node || typeof node !== "object") return false;
    var own = ownField(node, "reviewed");
    var ownMs = own === "" ? NaN : reviewStampMs(own);
    if (own !== "" && !isFinite(ownMs)) return false; // garbage: never flagged
    var baseMs = reviewStampMs(ownField(root, "reviewed"));
    var since = Math.max(isFinite(ownMs) ? ownMs : -Infinity, isFinite(baseMs) ? baseMs : -Infinity);
    if (since === -Infinity) return false; // nothing has been reviewed yet
    var changedMs = fileMs(node);
    if (isFinite(changedMs) && changedMs > since + REVIEW_TOLERANCE_MS) return true;
    if (own !== "" || !isFinite(baseMs)) return false;
    var createdMs = reviewStampMs(ownField(node, "created"));
    return isFinite(createdMs) && createdMs > baseMs;
  }

  /** The ids of tree `tree`'s nodes in preorder from the root (loop-safe), or []. */
  function mapOrder(tree) {
    if (!tree || typeof tree.root !== "string") return [];
    return [tree.root].concat(descendants(tree, tree.root));
  }

  function nodeMap(nodes) {
    var byId = new Map();
    (Array.isArray(nodes) ? nodes : []).forEach(function (n) {
      if (n && typeof n === "object" && typeof n.id === "string") byId.set(n.id, n);
    });
    return byId;
  }

  /** The questions that have options (children) but no `chosen` one, in map order (as lint's "decision pending"). */
  function pendingDecisions(tree, nodes) {
    var byId = nodeMap(nodes);
    return mapOrder(tree).filter(function (id) {
      if (!byId.has(id) || ownField(byId.get(id), "kind") !== "question") return false;
      var kids = kidsOf(tree, id).filter(function (kid) { return byId.has(kid); });
      return kids.length > 0 && !kids.some(function (kid) { return ownField(byId.get(kid), "status") === "chosen"; });
    });
  }

  /**
   * What the review queue lists, in map order: {pending: questions to decide, changed: ideas to look at}.
   * File times only count with `options.useMtime` (server mode); without it, only (b) of needsReview applies.
   */
  function reviewQueue(nodes, tree, options) {
    var useMtime = !!(options && options.useMtime);
    var byId = nodeMap(nodes);
    var root = tree && typeof tree.root === "string" && byId.has(tree.root) ? byId.get(tree.root) : null;
    var now = Date.now();
    var changed = mapOrder(tree).filter(function (id) {
      if (!byId.has(id)) return false;
      var node = byId.get(id);
      return needsReview(useMtime ? node : { id: node.id, fields: node.fields }, root, now);
    });
    return { pending: pendingDecisions(tree, nodes), changed: changed };
  }

  /* -- starting Claude on a branch (the "Open in new terminal" and "Copy start command" actions) -- */

  var ID_RE = /^[a-z0-9-]+$/;
  var NAME_MAX = 64;
  var CONTROL_RE = /[\x00-\x1f\x7f]/;

  /** The first prompt of a new session on idea `id` of brainstorm `slug`; null unless both are slugs. */
  function starterPrompt(slug, id) {
    var ok = [slug, id].every(function (s) { return typeof s === "string" && s.length <= NAME_MAX && ID_RE.test(s); });
    if (!ok) return null;
    return "Continue the idea map brainstorms/" + slug + " on branch " + id +
      ": use the ideamap skill's context command and pick up from its Work log.";
  }

  /** `s` as one POSIX shell word in single quotes ("'" as '\''); null for non-text or control characters. */
  function shellQuote(s) {
    if (typeof s !== "string" || CONTROL_RE.test(s)) return null;
    return "'" + s.replace(/'/g, "'\\''") + "'";
  }

  /** Text that may go into a command or a link: no control characters, no lone surrogates. */
  function plainText(s) {
    if (typeof s !== "string" || s === "" || CONTROL_RE.test(s)) return false;
    try {
      encodeURIComponent(s); // throws on a lone surrogate
      return true;
    } catch (e) {
      return false;
    }
  }

  // Characters that may hide or visually reorder a path in the copy box: format characters (bidi
  // controls, zero-width), line and paragraph separators and C1 controls. Built at run time with a
  // fallback, so an engine without Unicode property escapes still loads this file.
  var HIDDEN_CHARS_RE = (function () {
    try {
      return new RegExp("[\\p{Cf}\\p{Zl}\\p{Zp}\\u0080-\\u009f]", "u");
    } catch (e) {
      return /[\u0080-\u009f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/;
    }
  }());

  /**
   * A project folder Claude may be started in: an absolute path (it is the deep link's cwd) of plain
   * text with no hidden characters, and not the filesystem root. The server refuses all of these too.
   */
  function startableProject(project) {
    return plainText(project) && project.charAt(0) === "/" && project !== "/" && !HIDDEN_CHARS_RE.test(project);
  }

  /** `cd <project> && claude <prompt>`, both quoted for a POSIX shell; null if either cannot be. */
  function startCommand(project, prompt) {
    if (!startableProject(project) || !plainText(prompt)) return null;
    return "cd " + shellQuote(project) + " && claude " + shellQuote(prompt);
  }

  /** The claude-cli:// deep link that opens a new terminal in `project` with `prompt` typed (not sent). */
  function launchLink(project, prompt) {
    if (!startableProject(project) || !plainText(prompt)) return null;
    return "claude-cli://open?cwd=" + encodeURIComponent(project) + "&q=" + encodeURIComponent(prompt);
  }

  return {
    buildTree: buildTree,
    descendants: descendants,
    detailLevel: detailLevel,
    ZOOM_MIN: ZOOM_MIN,
    ZOOM_MAX: ZOOM_MAX,
    FIT_MAX: FIT_MAX,
    SELECT_SCALE: SELECT_SCALE,
    SUMMARY_SCALE: SUMMARY_SCALE,
    NOTES_SCALE: NOTES_SCALE,
    wheelDelta: wheelDelta,
    wrapText: wrapText,
    fitView: fitView,
    placePeek: placePeek,
    peekLayout: peekLayout,
    slugifyUnique: slugifyUnique,
    cleanValue: cleanValue,
    nowIso: nowIso,
    dataBlockText: dataBlockText,
    pathTo: pathTo,
    sectionsOf: sectionsOf,
    hasTemplateSections: hasTemplateSections,
    missingSections: missingSections,
    incompleteSections: incompleteSections,
    reviewStampMs: reviewStampMs,
    needsReview: needsReview,
    pendingDecisions: pendingDecisions,
    reviewQueue: reviewQueue,
    starterPrompt: starterPrompt,
    shellQuote: shellQuote,
    startCommand: startCommand,
    launchLink: launchLink
  };
}));
