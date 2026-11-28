/* ideamap model: pure browser-side logic, no DOM and no network.
 *
 * A mirror of skills/ideamap/app/ideamap_lib/nodes.py (build_tree, descendants,
 * slugify_unique, clean_value, now_iso), needed because the standalone (shared-file)
 * mode has no server. Keep both sides in step: tests/js/model.test.js and
 * tests/test_nodes.py pin the same cases. missingSections mirrors card.py's missing_sections
 * (both are held to tests/fixtures/sections_cases.json), needsReview mirrors card.py's needs_review (both
 * are held to tests/fixtures/review_cases.json). The start-command helpers quote the
 * project path for the "Open in new terminal" / "Copy start command" actions. The map helpers
 * (detailLevel, wheelDelta, wrapText, fitView, placePeek, the zoom constants and the card geometry) are
 * ui.js's layout math. workLogOf mirrors card.py's split_work_log (both are held to
 * tests/fixtures/worklog_cases.json); stageOf, confidenceOf and the STAGES / CONFIDENCES / MARKS / HELP
 * tables are what the map's colours, its legend and its help panel show; unseenIds / parseSeen /
 * rememberSeen are the NEW badge's bookkeeping. splitDetails / joinDetails (byte-exact: join(split(x)) === x),
 * trimParts, workLogIndex, appendWorkLog and sectionHint are what the editor's section boxes are built on.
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

  function freeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.keys(value).forEach(function (key) { freeze(value[key]); });
      Object.freeze(value);
    }
    return value;
  }

  // The card geometry ui.js draws with (map units). One card height per detail level, the same for every
  // card (so the layout never moves on zoom): up to TITLE_LINES title lines, plus `summaryRows` summary lines
  // at the "summary" and "notes" levels. The tallest card is MIN_GAP shorter than the vertical step, so
  // siblings never touch; tests/js/model.test.js holds these relations.
  var NODE_SIZE = freeze([82, 240]);   // [vertical step between siblings, horizontal step per depth]
  var CARD_W = 200;
  var MIN_GAP = 10;
  var TITLE_LINES = 2;
  var TITLE_STEP = 16;                 // line spacing of the card's title lines
  var SUMMARY_STEP = 14;               // and of its summary lines
  var ROWS_GAP = 2;                    // between the title and the summary
  var CARD_TITLES = freeze({ h: 44, summaryRows: 0 });  // 2 x 16 + 12
  var CARD_SUMMARY = freeze({ h: 72, summaryRows: 2 }); // 2 x 16 + 2 + 2 x 14 + 10
  var PEEK = freeze({                  // the selected card's raised peek (ui.js's peek section)
    width: 320, pad: 10, titleLines: 3, summaryLines: 5, titleStep: 18, summaryStep: 16, gap: 4,
    minK: 1, maxK: 1.3,                // on screen it shows as at a zoom between these (peekLayout)
    maxShare: 0.6, minWidth: 160,      // and takes at most 60% of the map's width (narrower: more lines)
    margin: 8                          // screen px kept between the peek and the edge of the map
  });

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

  /* -- stage, confidence and NEW: what the map's colours and badges show (ui.js draws, the legend explains) -- */

  var WORK_LOG_KEYS = new Set(["work log", "state of play"]); // headingKey of "Work log" and its old name

  /**
   * The body of the first non-blank "### Work log" or (its old name) "### State of play" section, or "".
   * The same answer as card.py's split_work_log (both are held to tests/fixtures/worklog_cases.json).
   */
  function workLogOf(details) {
    var sections = sectionsOf(details);
    for (var i = 0; i < sections.length; i++) {
      if (sections[i].body !== "" && WORK_LOG_KEYS.has(headingKey(sections[i].heading))) return sections[i].body;
    }
    return "";
  }

  /* -- the editor's section boxes: details cut into a preamble and "### " sections, and put back byte for byte -- */

  var WORK_LOG = "Work log";
  var LINE_RE = /[^\r\n]*(?:\r\n|\n|\r)?/y; // one line with its own ending (\r\n, \n or a lone \r, as sectionsOf)
  var ENDS_LINE_RE = /(?:\r\n|\n|\r)$/;

  /**
   * `details` cut at its "### " headings -> {preamble, sections: [{heading, raw, body}]}, so that
   * joinDetails(splitDetails(x)) === x for every string x. A heading is a line that starts with exactly "### "
   * outside a fenced block (the rule sectionsOf uses); `raw` is that whole line with its own line ending,
   * `heading` its text after "### " (ASCII-stripped, for the label), `body` everything up to the next heading.
   * Text before the first heading is the preamble. Duplicate and unknown headings are sections like any other.
   */
  function splitDetails(details) {
    var text = typeof details === "string" ? details : "";
    var parts = { preamble: "", sections: [] };
    var current = null;
    var fenced = false;
    var at = 0;
    while (at < text.length) {
      LINE_RE.lastIndex = at;
      var line = LINE_RE.exec(text)[0];
      at += line.length;
      var content = line.replace(ENDS_LINE_RE, "");
      if (content.replace(/^[ \t\n\r\f\v]+/, "").indexOf(FENCE) === 0) {
        fenced = !fenced;
      } else if (!fenced && content.indexOf("### ") === 0) {
        current = { heading: asciiStrip(content.slice(4)), raw: line, body: "" };
        parts.sections.push(current);
        continue;
      }
      if (current) current.body += line;
      else parts.preamble += line;
    }
    return parts;
  }

  /**
   * The details text of `parts` (as splitDetails returns them, possibly with edited preamble/bodies): the
   * preamble, then each section's `raw` heading line (or "### <heading>" for a section without one) and body.
   * What splitDetails cut comes back unchanged; an edited part never fuses with a heading: a line ending is
   * added before a heading that would not start a line, and after a heading line that has none when a body follows.
   */
  function joinDetails(parts) {
    var preamble = parts && typeof parts.preamble === "string" ? parts.preamble : "";
    var sections = parts && Array.isArray(parts.sections) ? parts.sections : [];
    var out = preamble;
    sections.forEach(function (s) {
      var raw = s && typeof s.raw === "string" ? s.raw : "### " + (s && typeof s.heading === "string" ? s.heading : "") + "\n";
      var body = s && typeof s.body === "string" ? s.body : "";
      if (out !== "" && !ENDS_LINE_RE.test(out)) out += "\n";
      out += raw;
      if (body !== "" && !ENDS_LINE_RE.test(raw)) out += "\n";
      out += body;
    });
    return out;
  }

  /**
   * A section body as a box shows it -> {lead, text, trail} with lead + text + trail === body: `lead` is the
   * whole blank lines it starts with, `trail` the blanks and line endings it ends with, `text` what is between.
   */
  function trimParts(body) {
    var value = typeof body === "string" ? body : "";
    var lead = /^(?:[ \t]*(?:\r\n|\n|\r))*/.exec(value)[0];
    var end = value.length;
    while (end > lead.length && " \t\r\n".indexOf(value.charAt(end - 1)) >= 0) end--; // a loop: no regex backtracking on 1 MB
    return { lead: lead, text: value.slice(lead.length, end), trail: value.slice(end) };
  }

  /**
   * Which of `sections` (splitDetails's) the Work log box shows: the first non-blank "Work log" or (its old
   * name) "State of play" section, as workLogOf reads it; else the first such section; else -1.
   */
  function workLogIndex(sections) {
    var first = -1;
    var list = Array.isArray(sections) ? sections : [];
    for (var i = 0; i < list.length; i++) {
      if (!list[i] || typeof list[i].heading !== "string" || !WORK_LOG_KEYS.has(headingKey(list[i].heading))) continue;
      if (asciiStrip(String(list[i].body)) !== "") return i;
      if (first < 0) first = i;
    }
    return first;
  }

  /**
   * `details` with a new "### Work log" section holding `text` at its end, for an idea that has none yet and
   * whose (new) Work log box the user typed into; `details` unchanged when `text` is blank (an untouched box).
   */
  function appendWorkLog(details, text) {
    var base = typeof details === "string" ? details : "";
    var body = typeof text === "string" ? text : "";
    if (asciiStrip(body) === "") return base;
    var gap = "";
    if (base !== "" && !endsWithBlankLine(base)) gap = ENDS_LINE_RE.test(base) ? "\n" : "\n\n";
    return base + gap + "### " + WORK_LOG + "\n" + body;
  }

  /**
   * Whether `details` ends inside a fenced block that is never closed (the fence rule of splitDetails and
   * sectionsOf: a line starting with ``` after ASCII blanks; ~~~ does not count). A heading added after
   * such text would be inside the fence, so the editor does not offer to append a Work log there.
   */
  function endsInOpenFence(details) {
    var text = typeof details === "string" ? details : "";
    var fenced = false;
    var at = 0;
    while (at < text.length) {
      LINE_RE.lastIndex = at;
      var line = LINE_RE.exec(text)[0];
      at += line.length;
      if (line.replace(ENDS_LINE_RE, "").replace(/^[ \t\n\r\f\v]+/, "").indexOf(FENCE) === 0) fenced = !fenced;
    }
    return fenced;
  }

  /** `text` as a merge compares it: line endings as \n, no trailing blanks or line endings. */
  function trailNorm(text) {
    var s = String(text).replace(/\r\n?/g, "\n");
    var end = s.length;
    while (end > 0 && " \t\n".indexOf(s.charAt(end - 1)) >= 0) end--; // a loop: no regex backtracking on 1 MB
    return s.slice(0, end);
  }

  /** The merge key of a heading: as headingKey, with the Work log's old name the same key as "work log". */
  function mergeKey(heading) {
    var k = headingKey(heading);
    return WORK_LOG_KEYS.has(k) ? "work log" : k;
  }

  /** One side of a merge: its preamble and its sections by merge key (`repeats` when a key occurs twice). */
  function mergeSide(details) {
    var parts = splitDetails(details);
    var side = { pre: parts.preamble, keys: [], byKey: new Map(), repeats: false };
    parts.sections.forEach(function (s) {
      var k = mergeKey(s.heading);
      if (side.byKey.has(k)) side.repeats = true;
      side.keys.push(k);
      side.byKey.set(k, { key: k, head: s.raw, body: s.body, label: k === "work log" ? WORK_LOG : s.heading || "(untitled section)" });
    });
    return side;
  }

  /** The user's choice between the base, mine and theirs versions of one value, compared as trailNorm. */
  function pickVersion(b, m, t) {
    if (b !== null && trailNorm(m) === trailNorm(b)) return { value: t, conflict: false }; // the user left it alone
    var conflict = (b === null || trailNorm(t) !== trailNorm(b)) && trailNorm(t) !== trailNorm(m);
    return { value: m, conflict: conflict };
  }

  /**
   * "Keep mine" for the details, section by section: a three-way merge of `base` (what the user started from),
   * `mine` (the editor's text) and `theirs` (the file now) -> {text, overwritten, deleted, ambiguous}.
   *  - Parts are the preamble and the sections, keyed by heading (headingKey; "State of play" is the Work log's
   *    key too). A heading that occurs twice on any side makes the merge ambiguous: {ambiguous: true, text: mine}
   *    (the caller replaces the file's details with the user's, and says so).
   *  - A part's heading line and its body merge separately: what the user changed takes the user's version, the
   *    rest the file's (its edits, additions and deletions), so a rename on disk and a body edit both survive.
   *    "Changed" ignores trailing blanks and line endings (and CRLF against LF); the text kept is the chosen
   *    side's own. Both changed differently: the user's wins and the part's label is in `overwritten`.
   *  - A part the user deleted stays deleted (in `deleted` when the file changed it); a part the file deleted
   *    goes unless the user changed it (then kept, in `overwritten`); added parts are kept.
   *  - The order is the file's, or the user's when the user reordered sections; a part only one side has goes
   *    after its predecessor on that side (else before its successor, else last), and keeps its blank line.
   * Exact: when only one side changed, that side's text comes back unchanged.
   */
  function mergeDetailsReport(base, mine, theirs) {
    var b = typeof base === "string" ? base : "";
    var m = typeof mine === "string" ? mine : "";
    var t = typeof theirs === "string" ? theirs : "";
    var result = { text: t, overwritten: [], deleted: [], ambiguous: false };
    if (m === b || m === t) return result;
    if (t === b) {
      result.text = m;
      return result;
    }
    var B = mergeSide(b);
    var Mi = mergeSide(m);
    var T = mergeSide(t);
    if (B.repeats || Mi.repeats || T.repeats) {
      result.text = m;
      result.ambiguous = true;
      return result;
    }
    var pre = pickVersion(B.pre, Mi.pre, T.pre);
    if (pre.conflict) result.overwritten.push("Other text");
    var kept = new Map(); // key -> {head, body, from: the side its body came from}
    function keep(k, head, body, from) { kept.set(k, { head: head, body: body, from: from }); }
    T.keys.forEach(function (k) {
      var bp = B.byKey.get(k) || null;
      var mp = Mi.byKey.get(k) || null;
      var tp = T.byKey.get(k);
      if (!mp) {
        if (!bp) keep(k, tp.head, tp.body, T); // the file added it
        else if (trailNorm(tp.head) !== trailNorm(bp.head) || trailNorm(tp.body) !== trailNorm(bp.body)) result.deleted.push(tp.label);
        return; // else the user deleted it: it stays deleted
      }
      var head = pickVersion(bp && bp.head, mp.head, tp.head);
      var body = pickVersion(bp && bp.body, mp.body, tp.body);
      if (head.conflict || body.conflict) result.overwritten.push(mp.label);
      keep(k, head.value, body.value, body.value === tp.body ? T : Mi);
    });
    Mi.keys.forEach(function (k) {
      if (T.byKey.has(k)) return;
      var bp = B.byKey.get(k) || null;
      var mp = Mi.byKey.get(k);
      if (!bp) {
        keep(k, mp.head, mp.body, Mi); // the user added it
      } else if (trailNorm(mp.head) !== trailNorm(bp.head) || trailNorm(mp.body) !== trailNorm(bp.body)) {
        keep(k, mp.head, mp.body, Mi); // the file deleted what the user changed: the user's, reported
        result.overwritten.push(mp.label);
      }
    });
    // the order: the user's when the user reordered the sections both have with the base, else the file's
    var common = function (side) { return side.keys.filter(function (k) { return B.byKey.has(k) && Mi.byKey.has(k); }); };
    var reordered = common(Mi).join("\u0000") !== common(B).join("\u0000");
    var primary = reordered ? Mi : T;
    var secondary = reordered ? T : Mi;
    var order = primary.keys.filter(function (k) { return kept.has(k); });
    secondary.keys.forEach(function (k, i) {
      if (!kept.has(k) || order.indexOf(k) >= 0) return;
      var at = -1;
      for (var j = i - 1; j >= 0 && at < 0; j--) if (order.indexOf(secondary.keys[j]) >= 0) at = order.indexOf(secondary.keys[j]) + 1;
      for (var n = i + 1; n < secondary.keys.length && at < 0; n++) if (order.indexOf(secondary.keys[n]) >= 0) at = order.indexOf(secondary.keys[n]);
      order.splice(at < 0 ? order.length : at, 0, k);
    });
    // a part followed by something else than on its own side keeps a blank line before the next heading
    function separated(text, side, k, next) {
      var own = k === null ? side.keys[0] : side.keys[side.keys.indexOf(k) + 1];
      if (next === undefined || own === next || trailNorm(text) === "" || endsWithBlankLine(text)) return text;
      var eol = /\r\n/.test(text) ? "\r\n" : "\n";
      var end = text.length;
      while (end > 0 && " \t\r\n".indexOf(text.charAt(end - 1)) >= 0) end--;
      return text.slice(0, end) + eol + eol;
    }
    var preSide = pre.value === T.pre ? T : Mi;
    var sections = order.map(function (k, i) {
      var p = kept.get(k);
      return { raw: p.head, body: separated(p.body, p.from, k, order[i + 1]) };
    });
    result.text = joinDetails({ preamble: separated(pre.value, preSide, null, order[0]), sections: sections });
    return result;
  }

  /** The text of mergeDetailsReport. */
  function mergeDetails(base, mine, theirs) {
    return mergeDetailsReport(base, mine, theirs).text;
  }

  /** Whether `text` ends with a blank line: a line ending, blanks, then a line ending. */
  function endsWithBlankLine(text) {
    var end = text.length;
    if (!ENDS_LINE_RE.test(text)) return false;
    end -= text.slice(-2) === "\r\n" ? 2 : 1;
    while (end > 0 && (text.charAt(end - 1) === " " || text.charAt(end - 1) === "\t")) end--;
    return end > 0 && (text.charAt(end - 1) === "\n" || text.charAt(end - 1) === "\r");
  }

  var WORK_LOG_HINT = "A short summary of what was tried, learned and what is next. Claude keeps it current.";
  // The hint under a section box, by heading (as the skill's templates describe each section).
  var SECTION_HINTS = freeze({
    "problem": "What is being decided and why.",
    "constraints": "The limits any answer must respect.",
    "solved when": "How you will know it is solved.",
    "hypothesis": "What you expect to be true if this works.",
    "for / against": "The main reason for and the main reason against.",
    "cheapest test": "The smallest check that would tell.",
    "decision needed": "The choice to make, as one question.",
    "criteria": "What decides the choice.",
    "recommendation": "The current lean and why, or none yet."
  });

  /** The plain-language hint for a section box headed `heading` ("" for an unknown heading). */
  function sectionHint(heading) {
    var key = headingKey(typeof heading === "string" ? heading : "");
    if (WORK_LOG_KEYS.has(key)) return WORK_LOG_HINT;
    return hasOwn.call(SECTION_HINTS, key) ? SECTION_HINTS[key] : "";
  }

  // One source for the legend, the help panel and the CSS tokens (tests/test_app_files.py reads the ids).
  var STAGES = freeze([
    { id: "topic", label: "Topic", meaning: "The problem the whole map is about (the root idea)." },
    { id: "not-started", label: "Not started", meaning: "Open, and no work recorded yet (no Work log)." },
    { id: "in-progress", label: "In progress", meaning: "Open, with a Work log: work on it has started." },
    { id: "needs-decision", label: "Needs a decision", meaning: "A question with options, none of them chosen yet." },
    { id: "decided", label: "Decided", meaning: "A question with a chosen option (or marked chosen itself)." },
    { id: "chosen", label: "Chosen", meaning: "An option you picked. Its card has a check mark." },
    { id: "rejected", label: "Rejected", meaning: "Dropped. Its title is grey and struck through." },
    { id: "parked", label: "Parked", meaning: "Set aside for now. Its card is faded, with a dashed border." }
  ]);

  var CONFIDENCES = freeze([
    { id: "high", label: "High", meaning: "You are confident in this idea." },
    { id: "medium", label: "Medium", meaning: "You are fairly sure, with some doubts." },
    { id: "low", label: "Low", meaning: "You doubt this idea." },
    { id: "none", label: "Not set", meaning: "No confidence set yet. Only you set it, in the editor." }
  ]);

  var MARKS = freeze([
    { id: "selected", symbol: "Blue outline and soft glow", meaning: "The idea open in the editor, raised with up to three lines of title and five of summary." },
    { id: "focus", symbol: "Solid purple ring", meaning: "The focus: the idea you are working on now." },
    { id: "on-path", symbol: "Dashed purple ring, purple links", meaning: "The ideas on the path from the root to the focus." },
    { id: "in-progress", symbol: "Half-filled circle, bottom edge", meaning: "Colour by Stage: in progress (it has a Work log), so it shows without colour too." },
    { id: "confidence-level", symbol: "Three small bars, bottom edge", meaning: "Colour by Confidence: one filled bar is low, two medium, three high; no bars means not set." },
    { id: "new", symbol: "NEW", meaning: "Added since you last looked, and not opened yet. Selecting it clears the badge." },
    { id: "review", symbol: "Filled dot, top left", meaning: "New or changed since you last marked it reviewed." },
    { id: "incomplete", symbol: "Dotted circle, top right", meaning: "A template section is still empty (shown when zoomed in close)." },
    { id: "changed", symbol: "Amber glow", meaning: "The file just changed on disk (shown for two seconds)." },
    { id: "chosen", symbol: "Check mark ✓ before the title", meaning: "Chosen (an option) or decided (a question)." },
    { id: "rejected", symbol: "Struck-through title", meaning: "Rejected: an idea you dropped." },
    { id: "parked", symbol: "Faded card, dashed border", meaning: "Parked: set aside for now, not dropped." },
    { id: "question", symbol: "? before the title", meaning: "A question: a decision between the options under it." },
    { id: "orphan", symbol: "⚠ and a dashed orange border", meaning: "Its parent is missing (or part of a loop), so it hangs under the root." },
    { id: "fold", symbol: "− / + on the right edge", meaning: "Fold or unfold the ideas under it; a folded card shows how many are hidden." },
    { id: "notes", symbol: "“notes: n” at the bottom right", meaning: "How many lines of your own notes it has (shown when zoomed in close)." }
  ]);

  var HELP = freeze([
    { title: "Focus", text: "The idea you are working on now. It highlights that idea and its path on the map and, " +
      "on your next message, tells Claude to load its summary and work only inside it. It is saved on your computer, not in the project." },
    { title: "Work log", text: "A short summary of what was tried, what was learned and what is next for an idea. " +
      "Claude keeps it current, and it is what lets a fresh chat pick up where you left off." },
    { title: "History", text: "A dated list of what was done on an idea, with the git commit when the project is a git repository. " +
      "Claude's log command writes it; it is shown under the idea's editor (History) when the app runs from a server, " +
      "and it is not shared in the exported page." },
    { title: "Stage", text: "Where an idea stands, worked out from its status, its Work log and, for a question, its options. " +
      "Colour by Stage shows it; the legend lists the stages." },
    { title: "Confidence", text: "How sure you are of an idea: high, medium or low. Only you set it, in the editor; Claude never sets it. " +
      "Colour by Confidence shows it." },
    { title: "NEW", text: "Claude (or someone) added this idea and you have not opened it yet. Selecting it clears the badge; " +
      "this is remembered in this browser only." },
    { title: "Review", text: "The dot marks an idea that is new or changed since you last marked it reviewed. " +
      "Use Mark reviewed in the editor, or Mark all reviewed in the Review list." },
    { title: "Proposed options", text: "Every alternative Claude proposes in the chat is added to the map as an open option. " +
      "Claude says so in one line that starts with \"Added to map:\"." }
  ]);

  function labelOf(table, id, fallback) {
    for (var i = 0; i < table.length; i++) if (table[i].id === id) return table[i].label;
    return fallback;
  }

  /**
   * A card's stage, confidence and NEW in words, for its tooltip (and, after its title, its aria-label), so
   * none of them is told by colour alone: "Stage: In progress · Confidence: Low · NEW (not opened yet)".
   * The topic is never coloured by confidence, so it has no confidence part.
   */
  function cardFacts(stage, confidence, isNew) {
    var parts = ["Stage: " + labelOf(STAGES, stage, "Not started")];
    if (stage !== "topic") parts.push("Confidence: " + labelOf(CONFIDENCES, confidence, "Not set"));
    if (isNew) parts.push("NEW (not opened yet)");
    return parts.join(" · ");
  }

  /** "<title>. <cardFacts>" (the title with its whitespace collapsed, else the id): a card's aria-label. */
  function cardDescription(node, stage, confidence, isNew) {
    var title = ownField(node, "title").replace(/\s+/g, " ").trim();
    if (!title && node && typeof node.id === "string") title = node.id;
    var stop = /[.?!…:]$/.test(title) ? " " : ". "; // "Which one? Stage: …", not "Which one?. Stage: …"
    return (title ? title + stop : "") + cardFacts(stage, confidence, isNew);
  }

  var nodeMaps = new WeakMap(); // nodes array -> nodeMap(nodes): stageOf is called once per idea

  function nodeMapOf(nodes) {
    if (!Array.isArray(nodes)) return new Map();
    var byId = nodeMaps.get(nodes);
    if (!byId) {
      byId = nodeMap(nodes);
      nodeMaps.set(nodes, byId);
    }
    return byId;
  }

  /**
   * Where `node` stands (a STAGES id). The root and a topic are "topic"; status rejected/parked wins next.
   * A question is "decided" when it or one of its children is chosen, "needs-decision" when it has children
   * but none chosen (as pendingDecisions), else "not-started". Anything else is "chosen" by its status, else
   * "in-progress" with a Work log, else "not-started". `tree`/`nodes` as pendingDecisions takes them; fields,
   * children and nodes are read by own property only, so any id is safe.
   */
  function stageOf(node, tree, nodes) {
    if (!node || typeof node !== "object") return "not-started";
    var kind = ownField(node, "kind");
    var status = ownField(node, "status");
    if (kind === "topic" || node.id === ROOT_ID) return "topic";
    if (status === "rejected" || status === "parked") return status;
    if (kind === "question") {
      if (status === "chosen") return "decided";
      var byId = nodeMapOf(nodes);
      var kids = kidsOf(tree, node.id).filter(function (kid) { return byId.has(kid); });
      if (kids.some(function (kid) { return ownField(byId.get(kid), "status") === "chosen"; })) return "decided";
      return kids.length ? "needs-decision" : "not-started";
    }
    if (status === "chosen") return "chosen";
    return workLogOf(nodeDetails(node)) !== "" ? "in-progress" : "not-started";
  }

  /** The idea's confidence: "high", "medium" or "low" (ASCII blanks and case ignored), else "none". */
  function confidenceOf(node) {
    var value = headingKey(ownField(node, "confidence"));
    return value === "high" || value === "medium" || value === "low" ? value : "none";
  }

  var SEEN_CAP = 2000; // ids kept in localStorage["ideamap:seen:<slug>"]

  function stringsOnly(list) {
    return Array.isArray(list) ? list.filter(function (x) { return typeof x === "string"; }) : [];
  }

  /**
   * The ids to badge NEW: those of `nodeIds` not in `seenIds` (an array or a Set), once each, in order.
   * A first visit badges nothing (the app then records everything as seen).
   */
  function unseenIds(nodeIds, seenIds, firstVisit) {
    if (firstVisit) return [];
    var seen = seenIds instanceof Set ? seenIds : new Set(stringsOnly(seenIds));
    var out = new Set();
    stringsOnly(nodeIds).forEach(function (id) { if (!seen.has(id)) out.add(id); });
    return Array.from(out);
  }

  /**
   * The seen list to write when this page holds `current` and storage holds `stored` (another tab may have
   * added ids since this page read it): both, each id once, capped as rememberSeen caps.
   */
  function mergeSeen(stored, current, liveIds, cap) {
    return rememberSeen(stored, current, liveIds, cap);
  }

  /** The stored seen list (JSON text) -> its string ids (at most SEEN_CAP, the newest), or null when unusable. */
  function parseSeen(text) {
    if (typeof text !== "string") return null;
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return null;
    }
    if (!Array.isArray(data)) return null;
    var ids = stringsOnly(data);
    return ids.length > SEEN_CAP ? ids.slice(ids.length - SEEN_CAP) : ids;
  }

  /**
   * `seenIds` plus `addIds` (each id once, the added ones last), at most `cap` (default SEEN_CAP): over it,
   * the ids no longer in `liveIds` go first, then the oldest. So with more than SEEN_CAP ideas on the map the
   * oldest seen ones are dropped from the list and show as NEW again (a deliberate bound on storage).
   */
  function rememberSeen(seenIds, addIds, liveIds, cap) {
    var limit = cap === undefined ? SEEN_CAP : cap;
    var all = new Set(stringsOnly(seenIds));
    stringsOnly(addIds).forEach(function (id) { all.add(id); }); // an id already there keeps its place
    var list = Array.from(all);
    if (list.length > limit && Array.isArray(liveIds)) {
      var live = new Set(stringsOnly(liveIds));
      var extra = list.length - limit;
      list = list.filter(function (id) {
        if (extra > 0 && !live.has(id)) {
          extra--;
          return false;
        }
        return true;
      });
    }
    return list.length > limit ? list.slice(list.length - limit) : list;
  }

  /**
   * The decisions still to make, in map order: questions whose own status is open (a missing or unknown status
   * counts as open) that have children, none of them `chosen`. One rule with stageOf's "needs-decision" and
   * card.py's lint "decision pending" (all held to tests/fixtures/pending_cases.json).
   */
  function pendingDecisions(tree, nodes) {
    var byId = nodeMap(nodes);
    return mapOrder(tree).filter(function (id) {
      if (!byId.has(id) || ownField(byId.get(id), "kind") !== "question") return false;
      var status = ownField(byId.get(id), "status");
      if (status === "chosen" || status === "rejected" || status === "parked") return false;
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

  var TITLE_MAX = 60;
  // Characters a title shown in a prompt, a label or a terminal title must not carry: controls (C0, DEL, C1),
  // format characters (bidi, zero-width, tag characters), line/paragraph separators, other invisible ("default
  // ignorable") ones such as variation selectors and Hangul fillers, and lone surrogates. Line breaks and tabs
  // become a space first (TITLE_BREAK_RE). Built at run time with a fallback, as HIDDEN_CHARS_RE below.
  var TITLE_BREAK_RE = /[\t\n\v\f\r\x85\u2028\u2029]/;
  var TITLE_DROP_RE = (function () {
    try {
      return new RegExp("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}\\p{Default_Ignorable_Code_Point}]", "u");
    } catch (e) {
      return /[\x00-\x1f\x7f-\x9f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\ud800-\udfff]/;
    }
  }());
  var TITLE_SPACE_RE = /\s/;

  /**
   * A title made fit to be shown in a prompt, a button and a session name: hidden and control characters
   * dropped, line breaks and other white space as single spaces, `"` as `'` (the prompt puts the title in
   * double quotes), trimmed, and at most TITLE_MAX code points (the last one "…" when it was cut). "" when
   * nothing is left or `title` is not text. Reads only as far as it needs: a 1 MB title costs no more than
   * its first few visible characters, plus whatever hidden ones come before them.
   */
  function sanitizeTitle(title) {
    if (typeof title !== "string") return "";
    var out = [];
    var space = false;
    var cut = false;
    for (var ch of title) { // whole code points; a lone surrogate comes alone and is dropped
      if (TITLE_BREAK_RE.test(ch)) {
        space = out.length > 0;
        continue;
      }
      if (TITLE_DROP_RE.test(ch)) continue;
      if (TITLE_SPACE_RE.test(ch)) {
        space = out.length > 0;
        continue;
      }
      if (out.length + (space ? 1 : 0) >= TITLE_MAX) {
        cut = true;
        break;
      }
      if (space) out.push(" ");
      space = false;
      out.push(ch === "\"" ? "'" : ch);
    }
    if (!cut) return out.join("");
    out.length = TITLE_MAX - 1;
    return out.join("").replace(/ +$/, "") + "\u2026";
  }

  /**
   * The first prompt of a new session on idea `id` of brainstorm `slug`, naming the idea by its sanitised
   * `title` in quotes (left out when nothing is left of it); null unless `slug` and `id` are slugs. An "@" in
   * the title becomes a fullwidth "＠": Claude Code reads "@path" in a sent prompt as a file to attach.
   */
  function starterPrompt(slug, id, title) {
    var ok = [slug, id].every(function (s) { return typeof s === "string" && s.length <= NAME_MAX && ID_RE.test(s); });
    if (!ok) return null;
    var label = sanitizeTitle(title).replace(/@/g, "\uff20");
    return "Continue the idea map brainstorms/" + slug + " on branch " + id +
      (label ? ' ("' + label + '")' : "") +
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

  /**
   * `s` as one POSIX shell word made of plain ASCII: runs of ASCII as shellQuote does, runs of anything
   * else, and backslashes, as ANSI-C `$'\xHH...'` bytes of their UTF-8 (bash, zsh and ksh read both; the
   * value is the same; fish and tcsh refuse the line, so nothing runs: fish would read a backslash inside
   * single quotes as an escape).
   * A line pasted into an older bash (3.2, no bracketed paste) with a non-UTF-8 locale is read as key
   * presses, and every byte above 127 is then a Meta key: 0x85 is shell-expand-line (it runs `$(...)`
   * even inside single quotes), 0xA3 is insert-comment (it accepts the line, and the rest of the paste
   * runs as a new command). An ASCII-only line has no such bytes. Null for non-text, control characters
   * or a lone surrogate.
   */
  function shellWord(s) {
    if (typeof s !== "string" || CONTROL_RE.test(s)) return null;
    try {
      encodeURIComponent(s); // throws on a lone surrogate
    } catch (e) {
      return null;
    }
    var out = "";
    s.replace(/[\x00-\x5b\x5d-\x7f]+|[^\x00-\x5b\x5d-\x7f]+/g, function (run) {
      var plain = run.charCodeAt(0) < 0x80 && run.charAt(0) !== "\\";
      out += plain ? shellQuote(run) : "$'" + encodeURIComponent(run).replace(/%([0-9A-F]{2})/g,
        function (_m, hex) { return "\\x" + hex.toLowerCase(); }) + "'";
      return run;
    });
    return out || "''";
  }

  // In the copied command, the characters a shell may still expand or unquote while the line is pasted (history
  // expansion, readline's shell-expand-line, fish's backslash escapes) become look-alikes; only a title is mapped.
  var PASTE_LOOKALIKES = { "$": "\uff04", "`": "\uff40", "!": "\uff01", "\\": "\uff3c" };

  /**
   * `text` with `$`, backtick, `!` and `\` as the fullwidth look-alikes ＄ ｀ ！ ＼ (for the copied command
   * only). fish reads `\'` and `\\` as escapes even inside single quotes: a backslash could let a title out.
   */
  function pasteSafe(text) {
    return String(text).replace(/[$`!\\]/g, function (c) { return PASTE_LOOKALIKES[c]; });
  }

  /**
   * `cd <project> && claude --plugin-dir <dir> -n <name> <prompt>`, every part one plain-ASCII shell word
   * (shellWord); `--plugin-dir` only with `opts.pluginDir` (an absolute path like the project's), `-n` only
   * with a non-empty `opts.name` (the session's display name: the sanitised title). The name and the prompt
   * go through pasteSafe (the paths stay exact). Null if any part cannot be: the name and the prompt may
   * hold no control, C1, bidi or other format character.
   */
  function startCommand(project, prompt, opts) {
    if (!startableProject(project) || !plainText(prompt) || HIDDEN_CHARS_RE.test(prompt)) return null;
    var pluginDir = opts && typeof opts === "object" ? opts.pluginDir : null;
    var name = opts && typeof opts === "object" ? opts.name : null;
    var parts = ["cd", shellWord(project), "&&", "claude"];
    if (pluginDir !== undefined && pluginDir !== null && pluginDir !== "") {
      if (!startableProject(pluginDir)) return null;
      parts.push("--plugin-dir", shellWord(pluginDir));
    }
    if (name !== undefined && name !== null && name !== "") {
      if (!plainText(name) || HIDDEN_CHARS_RE.test(name)) return null;
      parts.push("-n", shellWord(pasteSafe(name)));
    }
    parts.push(shellWord(pasteSafe(prompt)));
    return parts.join(" ");
  }

  // the install, in the user's terminal, once: the repository as a marketplace (it is one, named ideamap), then
  // its plugin; a plugin from a marketplace on a local path loads in place, and both steps are idempotent
  var INSTALL_ADD = "claude plugin marketplace add ";
  var INSTALL_PLUGIN = "claude plugin install ideamap@ideamap";

  /** The command that installs the plugin at `pluginDir` for good; null unless it is a path the app may show. */
  function installCommand(pluginDir) {
    if (!startableProject(pluginDir)) return null;
    return INSTALL_ADD + shellWord(pluginDir) + " && " + INSTALL_PLUGIN;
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
    NODE_SIZE: NODE_SIZE,
    CARD_W: CARD_W,
    MIN_GAP: MIN_GAP,
    TITLE_LINES: TITLE_LINES,
    TITLE_STEP: TITLE_STEP,
    SUMMARY_STEP: SUMMARY_STEP,
    ROWS_GAP: ROWS_GAP,
    CARD_TITLES: CARD_TITLES,
    CARD_SUMMARY: CARD_SUMMARY,
    PEEK: PEEK,
    workLogOf: workLogOf,
    WORK_LOG: WORK_LOG,
    splitDetails: splitDetails,
    joinDetails: joinDetails,
    trimParts: trimParts,
    workLogIndex: workLogIndex,
    appendWorkLog: appendWorkLog,
    endsInOpenFence: endsInOpenFence,
    mergeDetails: mergeDetails,
    mergeDetailsReport: mergeDetailsReport,
    SECTION_HINTS: SECTION_HINTS,
    sectionHint: sectionHint,
    stageOf: stageOf,
    confidenceOf: confidenceOf,
    STAGES: STAGES,
    CONFIDENCES: CONFIDENCES,
    MARKS: MARKS,
    HELP: HELP,
    SEEN_CAP: SEEN_CAP,
    unseenIds: unseenIds,
    parseSeen: parseSeen,
    rememberSeen: rememberSeen,
    mergeSeen: mergeSeen,
    cardFacts: cardFacts,
    cardDescription: cardDescription,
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
    TITLE_MAX: TITLE_MAX,
    sanitizeTitle: sanitizeTitle,
    shellQuote: shellQuote,
    shellWord: shellWord,
    pasteSafe: pasteSafe,
    startCommand: startCommand,
    installCommand: installCommand,
    launchLink: launchLink
  };
}));
