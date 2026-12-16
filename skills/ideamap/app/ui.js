/* ideamap UI: the zoomable left-to-right map and the editor panel beside it.
 *
 * Builds all markup inside #app and reads and writes the nodes through a store (store.js; never
 * fetch directly). Two modes, chosen by the page's #ideamap-data block:
 *   null      server mode: the folder behind `ideamap.py serve`, kept live by polling.
 *   the data  standalone mode (a shared file opened from disk): the ideas live in memory, a Save
 *             button writes a new copy of the file, and a localStorage backup survives a crash.
 * Sections, in order:
 *   constants and state · page layout · text fitting · render · zoom · peek · fold · selection ·
 *   banner · polling · local node updates · editor · focus and new terminal · review aids ·
 *   standalone mode · debug handle · start.
 *
 * Text that comes from idea files (titles, summaries, details, notes, the slug) is only ever
 * written with textContent (d3 .text()), form .value or into an SVG <title>; never innerHTML,
 * since shared files come from other people. The one HTML path is the editor's Markdown preview,
 * which renders into an iframe with an empty sandbox (no scripts, no same-origin).
 */
(function () {
  "use strict";

  var d3 = window.d3;
  var Model = window.IdeamapModel;
  var hasOwn = Object.prototype.hasOwnProperty;

  // ---- constants and state ----

  var POLL_MS = 1500;
  var CHANGED_MS = 2000;            // how long an externally changed node keeps the "changed" class
  var ZOOM_STEP = 1.4;              // #zoom-in multiplies the scale by this, #zoom-out divides
  var FIT_PADDING = 40;             // the zoom limits and the fit cap are Model.ZOOM_MIN/ZOOM_MAX/FIT_MAX
  // The card geometry lives in model.js, where tests/js/model.test.js holds its relations (cards fit the
  // vertical step with a gap, two title lines fit, the peek's size limits).
  var NODE_SIZE = Model.NODE_SIZE;  // [vertical step between siblings, horizontal step per depth]
  var CARD_W = Model.CARD_W;
  var TITLE_LINES = Model.TITLE_LINES;
  var TITLE_STEP = Model.TITLE_STEP;
  var SUMMARY_STEP = Model.SUMMARY_STEP;
  var ROWS_GAP = Model.ROWS_GAP;
  var CARD_TITLES = Model.CARD_TITLES;
  var CARD_SUMMARY = Model.CARD_SUMMARY;
  var CARD_H_MAX = CARD_SUMMARY.h;
  var PAD_X = 10;
  var PEEK = Model.PEEK;            // the selected card's raised peek (see the peek section)
  var FOLD_R = 8;
  var MOVE_MS = 250;                // layout changes (fold, added/removed ideas) slide into place
  var FONTS = {
    title: { size: 13, weight: 600 },
    summary: { size: 11.5, weight: 400 },
    notes: { size: 10.5, weight: 600 },
    peek: { size: 12, weight: 400 }
  };
  // Highest priority first: only one banner shows at a time. "editor" (a failed save, add or
  // delete) shows as data-kind="error" but is a separate slot, so a poll clearing its own error
  // never clears the editor's. "focus" (Set/Clear focus failed) is its own slot too, below the
  // editor's, so it neither hides nor clears a refused save; it is dismissible.
  // "nobackup" (a backup could not be written) outranks the restore offer: it must be seen even
  // while an offer waits, and it is dismissible.
  // "review" (Mark all reviewed failed) is a dismissible slot of its own, like "focus".
  // "merged" (Keep mine replaced the file's version of a section) is an info slot below the editor's, dismissible.
  var BANNER_ORDER = ["conflict", "editor", "merged", "focus", "review", "error", "nobackup", "backup", "skipped"];
  var BANNER_DATA_KIND = { editor: "error", focus: "error", review: "error" };
  var ROOT_ID = "root";
  var NO_ROOT_MESSAGE = "This brainstorm has no root idea (root.md), so there is nothing to draw.";

  var state = {
    store: null,
    nodes: [],                      // as the store last listed them
    byId: new Map(),
    tree: { root: null, children: {}, orphans: [] },
    orphans: new Set(),
    loaded: false,                  // a list() has succeeded at least once
    stale: false,                   // the last redraw failed: the next poll redraws even without changes
    fitted: false,                  // the initial fit has actually run (on a non-empty map)
    folded: new Set(),
    selected: null,
    changedUntil: new Map(),        // id -> time (ms) until which it is shown as changed
    detail: null,                   // "titles" | "summary" | "notes"
    layout: [],                     // the visible d3 hierarchy nodes of the last render
    review: { pending: [], changed: [] }, // Model.reviewQueue of the last redraw
    reviewSet: new Set(),           // review.changed, for drawNode
    writing: 0,                     // store writes (update/create/remove) in flight
    writeGen: 0,                    // bumped when a write starts or ends: a poll that overlapped one is dropped
    colorBy: "stage",               // "stage" | "confidence": what the card colours show (see the legend section)
    stages: new Map(),              // id -> Model.stageOf, recomputed on each redraw
    unseen: new Set()               // ids badged NEW (see the legend section)
  };
  // Standalone mode only (see that section).
  var sa = {
    pristine: null,                 // a copy of the page as it was loaded, before the app changed it
    blockText: "",                  // the #ideamap-data text as loaded
    embedded: [],                   // its nodes
    canSave: false,                 // the embedded ideas were readable (never save over a damaged file)
    book: null,                     // the file's backups (store.js createBackupBook): offers and this page's copy
    timer: null,                    // the pending (debounced) backup write
    noBackupDismissed: false,
    saving: false,
    handle: null                    // the file the File System Access API saved to: later saves go there
  };
  var banners = {};                 // kind -> {text, detail, actions}
  var bannerShown = null;           // the banners[] entry currently in #banner
  var dom = {};
  var zoom = null;

  function str(value) {
    return typeof value === "string" ? value : "";
  }

  function oneLine(text) {
    return str(text).replace(/\s+/g, " ").trim();
  }

  // Ruling: tree.children is a plain object and ids like "constructor" are legal, so only ever
  // read it through an own-property check.
  function kidsOf(id) {
    var children = state.tree.children;
    return hasOwn.call(children, id) ? children[id] : [];
  }

  function isFolded(id) {
    return state.folded.has(id) && kidsOf(id).length > 0;
  }

  function notesCount(notes) {
    return str(notes).split(/\r\n|\n|\r/).filter(function (line) { return line.trim() !== ""; }).length;
  }

  function moveMs() {
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    return reduce ? 0 : MOVE_MS;
  }

  // ---- page layout ----

  function buildLayout() {
    var app = d3.select("#app");

    var header = app.append("header");
    header.append("span").attr("class", "brand").text("ideamap");
    dom.slug = header.append("span").attr("class", "slug");
    header.append("span").attr("class", "spacer");
    buildFocusChip(header); // server mode only
    buildReviewButton(header);
    buildHelpButton(header);
    var zoomBox = header.append("div").attr("class", "zoom").attr("role", "group").attr("aria-label", "Zoom");
    headerButton(zoomBox, "zoom-out", "−", "Zoom out (−)").on("click", function () { zoomBy(1 / ZOOM_STEP); });
    headerButton(zoomBox, "zoom-in", "+", "Zoom in (+)").on("click", function () { zoomBy(ZOOM_STEP); });
    headerButton(zoomBox, "zoom-fit", "Fit", "Fit the map to the window (0)").on("click", zoomFit);
    dom.zoomSel = headerButton(zoomBox, "zoom-sel", "Selected", "Zoom to the selected idea (F)")
      .property("disabled", true).on("click", zoomToSelection);
    if (state.store.mode === "standalone") {
      dom.dirty = header.append("span").attr("id", "dirty").attr("role", "status").attr("data-dirty", "false");
      dom.save = headerButton(header, "btn-save", "Save", "Save this brainstorm as an HTML file (Ctrl/Cmd+S)")
        .on("click", function () { saveFile(); });
    }

    var main = app.append("main");
    var wrap = main.append("div").attr("class", "map-wrap");
    dom.svg = wrap.append("svg").attr("id", "map").attr("role", "tree").attr("aria-label", "Idea map")
      .attr("data-color-by", state.colorBy);
    // Safari sends a wheel event to an SVG only where SVG content is under the pointer (WebKit bugs 226683 and
    // 309779): this shape fills the map, so the wheel zooms over empty space too. It stays put when the map pans.
    dom.bg = dom.svg.append("rect").attr("class", "map-bg").attr("width", "100%").attr("height", "100%");
    dom.viewport = dom.svg.append("g").attr("class", "viewport");
    dom.links = dom.viewport.append("g").attr("class", "links");
    dom.nodes = dom.viewport.append("g").attr("class", "nodes");
    dom.peek = dom.viewport.append("g").attr("class", "peek-layer").attr("aria-hidden", "true"); // above every card
    dom.banner = wrap.append("div").attr("id", "banner").attr("role", "status").attr("hidden", "");
    buildReviewQueue(wrap);
    buildHelpPanel(wrap);
    // The editor panel for the selected idea (see the editor section).
    dom.editor = main.append("aside").attr("id", "editor").attr("aria-label", "Idea editor");
    buildLegend(wrap); // after the editor panel: it measures the map's width

    dom.svg.on("click.select", function (event) {
      // a click on empty map space; the peek lets clicks through to the cards below it, but a click on
      // its own text over empty space is not a request to close it
      if ((event.target === dom.svg.node() || event.target === dom.bg.node()) && !overPeek(event)) select(null);
    });
    document.addEventListener("keydown", onZoomKey);
    window.addEventListener("resize", positionPeek); // the peek's share of the map and its place in view
  }

  function headerButton(parent, id, label, tooltip) {
    return parent.append("button").attr("type", "button").attr("id", id)
      .attr("title", tooltip).attr("aria-label", tooltip).text(label);
  }

  // ---- text fitting (SVG text neither wraps nor has an ellipsis: text is measured, then Model.wrapText) ----

  var measureCtx = document.createElement("canvas").getContext("2d");
  var fontFamily = "sans-serif";
  var widthCache = new Map();

  function textWidth(text, font) {
    var key = font.size + "|" + font.weight + "|" + text;
    var width = widthCache.get(key);
    if (width === undefined) {
      if (widthCache.size > 5000) widthCache.clear();
      measureCtx.font = font.weight + " " + font.size + "px " + fontFamily;
      width = measureCtx.measureText(text).width;
      widthCache.set(key, width);
    }
    return width;
  }

  function appendText(parent, cls, font, x, y, text) {
    return parent.append("text").attr("class", cls).attr("x", x).attr("y", y).attr("dy", "0.35em")
      .attr("font-size", font.size).attr("font-weight", font.weight).text(text);
  }

  // ---- render ----

  var linkShape = d3.linkHorizontal().x(function (p) { return p[0]; }).y(function (p) { return p[1]; });

  /** Lay out the visible tree (folded subtrees left out) and draw it. Keeps pan/zoom as it is. */
  function render() {
    if (state.tree.root === null) {
      state.layout = [];
      renderLinks([]);
      renderNodes([]);
      renderPeek();
      return;
    }
    var hierarchy = d3.hierarchy(state.tree.root, function (id) {
      return isFolded(id) ? null : kidsOf(id);
    });
    d3.tree().nodeSize(NODE_SIZE)(hierarchy);
    state.layout = hierarchy.descendants();
    renderLinks(hierarchy.links());
    renderNodes(state.layout);
    renderPeek(); // its idea may have changed, moved or gone
    applyHighlight(); // the legend's highlight holds for new and moved cards
    updateLegendCounts();
  }

  /** The card geometry of the current detail level. */
  function cardShape() {
    return state.detail === "titles" ? CARD_TITLES : CARD_SUMMARY;
  }

  /** `font`'s width measure for Model.wrapText (through the cached textWidth). */
  function measureWith(font) {
    return function (text) { return textWidth(text, font); };
  }

  // d3's tree runs top-down: x is the vertical position, y the depth. Swapped here for left->right.
  function nodeTransform(d) {
    return "translate(" + d.y + "," + d.x + ")";
  }

  function linkPath(link) {
    return linkShape({
      source: [link.source.y + CARD_W + FOLD_R, link.source.x],
      target: [link.target.y, link.target.x]
    });
  }

  function renderLinks(links) {
    var paths = dom.links.selectAll("path.link").data(links, function (l) { return l.target.data; });
    paths.exit().remove();
    paths.transition("move").duration(moveMs()).attr("d", linkPath);
    paths.enter().append("path").attr("class", "link").attr("d", linkPath)
      .merge(paths)
      .classed("orphan", function (l) { return state.orphans.has(l.target.data); });
    applyLinkFocusClasses();
  }

  function renderNodes(layout) {
    var groups = dom.nodes.selectAll("g.node").data(layout, function (d) { return d.data; });
    groups.exit().remove();
    groups.transition("move").duration(moveMs()).attr("transform", nodeTransform);
    var entered = groups.enter().append("g")
      .attr("class", "node")
      .attr("tabindex", 0)
      .attr("role", "treeitem")
      .attr("transform", nodeTransform)
      .on("click", function (event, d) { select(d.data); })
      .on("dblclick", function (event) { event.stopPropagation(); }) // no zoom on a double-click
      .on("keydown", function (event, d) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          select(d.data);
        }
      });
    // The change glow sits outside the redrawn body so a redraw does not restart its fade; the
    // focus ring sits there too, so a parked (dimmed) idea still shows it at full strength.
    entered.append("rect").attr("class", "halo");
    entered.append("rect").attr("class", "focus-ring");
    entered.append("g").attr("class", "body");

    var all = entered.merge(groups);
    all.each(drawNode);
    applyNodeClasses();
  }

  /** (Re)draw one node's card for the current detail level. `this` is its g.node. */
  function drawNode(d) {
    var g = d3.select(this);
    var id = d.data;
    var node = state.byId.get(id);
    var fields = (node && node.fields) || {};
    var kind = str(fields.kind);
    var status = str(fields.status);
    var title = oneLine(fields.title) || id;
    var orphan = state.orphans.has(id);
    var hasKids = kidsOf(id).length > 0;
    var folded = isFolded(id);

    var shape = cardShape();
    var h = shape.h;
    var notes = state.detail === "notes" ? notesCount(node && node.notes) : 0;
    var gaps = templateGaps(node);
    var review = state.reviewSet.has(id);
    var stage = state.stages.get(id) || "not-started";
    var confidence = Model.confidenceOf(node);
    var unseen = state.unseen.has(id);

    g.attr("data-id", id)
      .attr("data-kind", kind)
      .attr("data-status", status)
      .attr("data-stage", stage)
      .attr("data-confidence", confidence)
      .attr("data-new", unseen ? "true" : "false")
      .attr("data-folded", folded ? "true" : "false")
      .attr("data-orphan", orphan ? "true" : "false")
      .attr("data-incomplete", gaps.length ? "true" : "false")
      .classed("incomplete", gaps.length > 0)
      .attr("data-review", review ? "true" : "false")
      .classed("needs-review", review)
      .attr("aria-level", d.depth + 1)
      .attr("aria-label", Model.cardDescription(node || { id: id }, stage, confidence, unseen)); // never colour alone
    g.select("rect.halo").attr("x", -5).attr("y", -h / 2 - 5)
      .attr("width", CARD_W + 10).attr("height", h + 10).attr("rx", 12);
    g.select("rect.focus-ring").attr("x", -6).attr("y", -h / 2 - 6)
      .attr("width", CARD_W + 12).attr("height", h + 12).attr("rx", 13);

    var body = g.select("g.body");
    body.selectAll("*").remove();
    var showGaps = gaps.length > 0 && state.detail === "notes";
    body.append("title").text(tooltipText(title, Model.cardFacts(stage, confidence, unseen), fields, orphan,
      showGaps ? gaps : [], review));
    body.append("rect").attr("class", "halo-select").attr("x", -3).attr("y", -h / 2 - 3)
      .attr("width", CARD_W + 6).attr("height", h + 6).attr("rx", 10);
    body.append("rect").attr("class", "card").attr("x", 0).attr("y", -h / 2)
      .attr("width", CARD_W).attr("height", h).attr("rx", kind === "question" ? 6 : 8);
    drawCardText(body, { title: title, kind: kind, status: status, orphan: orphan, settled: settledStage(stage) },
      str(fields.summary), notes, shape.summaryRows);
    if (hasKids) drawFold(body, id, folded);
    if (showGaps) drawIncompleteMark(body, gaps, h);
    if (review) drawReviewBadge(body, h);
    if (unseen) drawNewBadge(body, h);
    if (stage === "in-progress") drawProgressMark(body, h);
    if (stage !== "topic" && confidence !== "none") drawConfidenceBars(body, h, confidence);
  }

  /** Whether a stage gets the "✓" mark: a chosen option or a decided question. */
  function settledStage(stage) {
    return stage === "chosen" || stage === "decided";
  }

  function tooltipText(title, facts, fields, orphan, gaps, review) {
    var lines = [title, facts];
    if (orphan) {
      var parent = oneLine(fields.parent);
      lines.push(parent ? "⚠ Parent “" + parent + "” not found; shown under the root."
        : "⚠ No parent; shown under the root.");
    }
    if (gaps.length) lines.push(missingText(gaps));
    if (review) lines.push(REVIEW_TEXT);
    return lines.join("\n");
  }

  function missingText(gaps) {
    return "Missing: " + gaps.join(", ");
  }

  // The template sections an idea has started but not filled. An idea with no "### " section at all
  // is unstructured (every v1 idea): never flagged. Cached per node object (a new one per change).
  var gapsCache = new WeakMap();

  function templateGaps(node) {
    if (!node || typeof node !== "object") return [];
    var gaps = gapsCache.get(node);
    if (!gaps) {
      gaps = Model.incompleteSections(node);
      gapsCache.set(node, gaps);
    }
    return gaps;
  }

  /** The notes-level mark of an incomplete idea: a small dotted ring on the card's top edge. */
  function drawIncompleteMark(body, gaps, h) {
    var mark = body.append("g").attr("class", "incomplete-mark")
      .attr("transform", "translate(" + (CARD_W - 16) + "," + (-h / 2) + ")");
    mark.append("title").text(missingText(gaps));
    mark.append("circle").attr("class", "incomplete-hit").attr("r", 9);
    mark.append("circle").attr("class", "incomplete-dot").attr("r", 5);
  }

  var REVIEW_TEXT = "● New or changed since you last reviewed it";

  /** The mark of an idea to review (Model.needsReview): a small dot on the card's top edge, at every zoom level. */
  function drawReviewBadge(body, h) {
    var badge = body.append("g").attr("class", "review-badge")
      .attr("transform", "translate(14," + (-h / 2) + ")");
    badge.append("title").text(REVIEW_TEXT);
    badge.append("circle").attr("class", "review-dot").attr("r", 4);
  }

  var NEW_TEXT = "NEW: added since you last looked, not opened yet (select it to clear)";
  var NEW_BADGE = { w: 30, h: 13, right: 34 }; // its right end sits clear of the incomplete mark (CARD_W - 16, r 9)

  /** The mark of an idea not opened yet (see the legend section): a small "NEW" pill on the card's top edge. */
  function drawNewBadge(body, h) {
    var badge = body.append("g").attr("class", "new-badge")
      .attr("transform", "translate(" + (CARD_W - NEW_BADGE.right - NEW_BADGE.w) + "," + (-h / 2 - NEW_BADGE.h / 2) + ")");
    badge.append("title").text(NEW_TEXT);
    badge.append("rect").attr("width", NEW_BADGE.w).attr("height", NEW_BADGE.h).attr("rx", NEW_BADGE.h / 2);
    badge.append("text").attr("x", NEW_BADGE.w / 2).attr("y", NEW_BADGE.h / 2).attr("dy", "0.35em")
      .attr("text-anchor", "middle").text("NEW");
  }

  // The cues that tell stage and confidence without colour sit on the card's bottom edge (1 unit lower), left
  // of the NEW pill's column: clear of the card's own text (it ends above h/2 - 4 at both heights), of the
  // next card down (10 units below) and of its top-edge marks (NEW at CARD_W - 64.., the review dot at x 14,
  // the incomplete mark at CARD_W - 16) and of the fold toggle. Each shows in one colouring only (CSS).
  var EDGE_MARK = { x: CARD_W - 80, w: 26, h: 10, dy: 1 };
  var LEVELS = { low: 1, medium: 2, high: 3 };

  /** Three bars for `confidence` (filled: low 1, medium 2, high 3), on a small pill on the card's bottom edge. */
  function drawConfidenceBars(body, h, confidence) {
    var g = body.append("g").attr("class", "conf-level").attr("data-level", LEVELS[confidence] || 0)
      .attr("transform", "translate(" + EDGE_MARK.x + "," + (h / 2 + EDGE_MARK.dy) + ")");
    g.append("rect").attr("class", "edge-pill").attr("x", -EDGE_MARK.w / 2).attr("y", -EDGE_MARK.h / 2)
      .attr("width", EDGE_MARK.w).attr("height", EDGE_MARK.h).attr("rx", EDGE_MARK.h / 2);
    barSpecs(LEVELS[confidence] || 0).forEach(function (b) {
      g.append("rect").attr("class", b.filled ? "bar bar-on" : "bar bar-off")
        .attr("x", b.x).attr("y", b.y).attr("width", b.w).attr("height", b.h);
    });
  }

  /** The bars of a confidence level, centred on (0, 0): width 4, heights 3/5/7, bottoms aligned. */
  function barSpecs(level) {
    return [0, 1, 2].map(function (i) {
      var bh = 3 + 2 * i;
      return { x: -8 + i * 6, y: 3.5 - bh, w: 4, h: bh, filled: i < level };
    });
  }

  /** The in-progress cue: a half-filled circle on the card's bottom edge. */
  function drawProgressMark(body, h) {
    var g = body.append("g").attr("class", "progress-mark")
      .attr("transform", "translate(" + EDGE_MARK.x + "," + (h / 2 + EDGE_MARK.dy) + ")");
    g.append("circle").attr("class", "progress-ring").attr("r", 5);
    g.append("path").attr("class", "progress-half").attr("d", "M0,-5 A5,5 0 0 0 0,5 Z");
  }

  /**
   * The card's text, stacked and centred on y = 0: the title in up to TITLE_LINES lines (after the "⚠"
   * orphan, "?" question and "✓" chosen/decided marks; struck through when rejected), then up to `summaryRows` summary
   * lines, with "notes: n" right-aligned on the last of them when the notes level shows it. A title or
   * summary longer than its lines ends with "…" (Model.wrapText).
   */
  function drawCardText(body, t, summary, notes, summaryRows) {
    var marks = [];
    if (t.orphan) marks.push(["warn", "⚠"]);
    if (t.kind === "question") marks.push(["qmark", "?"]);
    if (t.settled) marks.push(["check", "✓"]);
    var x = marks.reduce(function (at, m) { return at + textWidth(m[1], FONTS.title) + 5; }, PAD_X);
    var titleLines = Model.wrapText(t.title, CARD_W - PAD_X - x, measureWith(FONTS.title), TITLE_LINES);
    var label = notes > 0 ? "notes: " + notes : "";
    var right = CARD_W - PAD_X - (label ? textWidth(label, FONTS.notes) + 8 : 0);
    var rows = summaryRows ? Model.wrapText(summary, right - PAD_X, measureWith(FONTS.summary), summaryRows) : [];
    if (label && !rows.length) rows = [""];
    var height = titleLines.length * TITLE_STEP + (rows.length ? ROWS_GAP + rows.length * SUMMARY_STEP : 0);
    var y = -height / 2 + TITLE_STEP / 2;
    marks.reduce(function (at, m) { return drawMark(body, m[0], m[1], at, y); }, PAD_X);
    titleLines.forEach(function (line, i) {
      var ly = y + i * TITLE_STEP;
      appendText(body, "title", FONTS.title, x, ly, line);
      if (t.status === "rejected") {
        body.append("line").attr("class", "strike")
          .attr("x1", x - 1).attr("x2", x + textWidth(line, FONTS.title) + 1).attr("y1", ly).attr("y2", ly);
      }
    });
    var ry = -height / 2 + titleLines.length * TITLE_STEP + ROWS_GAP + SUMMARY_STEP / 2;
    rows.forEach(function (line, i) {
      if (line) appendText(body, "summary", FONTS.summary, PAD_X, ry + i * SUMMARY_STEP, line);
    });
    if (label) {
      appendText(body, "notes", FONTS.notes, CARD_W - PAD_X, ry + (rows.length - 1) * SUMMARY_STEP, label)
        .attr("text-anchor", "end");
    }
  }

  function drawMark(body, cls, mark, x, y) {
    appendText(body, cls, FONTS.title, x, y, mark);
    return x + textWidth(mark, FONTS.title) + 5;
  }

  /** The fold toggle on the card's right edge; a folded node also shows how many ideas it hides. */
  function drawFold(body, id, folded) {
    var hidden = folded ? Model.descendants(state.tree, id).length : 0;
    var toggle = body.append("g").attr("class", "fold").attr("transform", "translate(" + CARD_W + ",0)")
      .attr("role", "button")
      .attr("aria-label", folded ? "Unfold" : "Fold")
      .on("click", function (event) {
        event.stopPropagation(); // folding does not change the selection
        toggleFold(id);
      })
      .on("dblclick", function (event) { event.stopPropagation(); });
    toggle.append("title").text(folded ? "Unfold (" + hidden + " hidden)" : "Fold");
    toggle.append("circle").attr("r", FOLD_R);
    toggle.append("text").attr("text-anchor", "middle").attr("dy", "0.35em").text(folded ? "+" : "−");
    if (folded) {
      body.append("text").attr("class", "hidden-count").attr("x", CARD_W + FOLD_R + 5).attr("dy", "0.35em")
        .text(String(hidden));
    }
  }

  function applyNodeClasses() {
    var now = Date.now();
    var path = focusPath();
    dom.nodes.selectAll("g.node")
      .classed("selected", function (d) { return d.data === state.selected; })
      .classed("changed", function (d) { return (state.changedUntil.get(d.data) || 0) > now; })
      .attr("aria-selected", function (d) { return d.data === state.selected ? "true" : "false"; })
      .classed("focus", function (d) { return d.data === fx.focus; })
      .attr("data-focus", function (d) { return d.data === fx.focus ? "true" : "false"; })
      .classed("on-focus-path", function (d) { return path.has(d.data); })
      .attr("data-onpath", function (d) { return path.has(d.data) ? "true" : "false"; });
  }

  // ---- zoom ----

  function setupZoom() {
    zoom = d3.zoom().scaleExtent([Model.ZOOM_MIN, Model.ZOOM_MAX]).wheelDelta(Model.wheelDelta).on("zoom", onZoom);
    dom.svg.call(zoom);
    dom.svg.call(zoom.transform, d3.zoomIdentity); // sets the initial data-detail
  }

  function onZoom(event) {
    dom.viewport.attr("transform", event.transform);
    var level = Model.detailLevel(event.transform.k);
    dom.svg.attr("data-detail", level);
    if (level !== state.detail) {
      state.detail = level;
      dom.nodes.selectAll("g.node").each(drawNode); // positions stay; only the cards change
    }
    positionPeek(); // it keeps a readable size and stays in view
  }

  // No transition: repeated clicks must compound exactly (1.4 per click).
  function zoomBy(factor) {
    dom.svg.call(zoom.scaleBy, factor);
  }

  /**
   * Zoom so that the map box `box` is centred, at scale <= maxScale; with `keepLeft`, a box too wide for the
   * map keeps its left edge in view instead. -> whether it ran (a map with a size).
   */
  function zoomToBox(box, maxScale, minScale, keepLeft) {
    var svgNode = dom.svg.node();
    var inset = legendInset();
    var width = svgNode.clientWidth - inset;
    var view = Model.fitView(box, width, svgNode.clientHeight, FIT_PADDING, maxScale, minScale);
    if (!view) return false;
    if (keepLeft && view.k * (box.x1 - box.x0) > width - 2 * FIT_PADDING) {
      view.x = FIT_PADDING - view.k * box.x0;
    }
    view.x += inset;
    dom.svg.call(zoom.transform, d3.zoomIdentity.translate(view.x, view.y).scale(view.k));
    return true;
  }

  /** The px the open legend covers on the map's left, when the map is wide enough to fit beside it (else 0). */
  function legendInset() {
    if (!lgDom.box || !lg.open) return 0;
    var map = dom.svg.node().getBoundingClientRect();
    var right = lgDom.box.getBoundingClientRect().right - map.left;
    return right > 0 && map.width - right >= 480 ? right : 0;
  }

  /** The map box of layout nodes `ds` with room for the tallest card (so a fit holds at every level). */
  function layoutBox(ds) {
    var box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
    ds.forEach(function (d) {
      box.x0 = Math.min(box.x0, d.y);
      box.x1 = Math.max(box.x1, d.y + CARD_W + FOLD_R + (isFolded(d.data) ? 24 : 0));
      box.y0 = Math.min(box.y0, d.x - CARD_H_MAX / 2);
      box.y1 = Math.max(box.y1, d.x + CARD_H_MAX / 2);
    });
    return box;
  }

  /**
   * Fit the visible nodes into the map with FIT_PADDING px around them, at scale <= Model.FIT_MAX.
   * -> whether it ran (not on an empty map or a map with no size yet).
   */
  function zoomFit() {
    if (!state.layout.length) return false;
    return zoomToBox(layoutBox(state.layout), Model.FIT_MAX, Model.ZOOM_MIN);
  }

  /** The visible layout node of the selected idea, or null (none, gone, or inside a folded branch). */
  function selectedLayout() {
    if (state.selected === null || !state.byId.has(state.selected)) return null;
    for (var i = 0; i < state.layout.length; i++) {
      if (state.layout[i].data === state.selected) return state.layout[i];
    }
    return null;
  }

  /**
   * Zoom to the selected idea and its (visible) children at about Model.SELECT_SCALE, centred; never so
   * far out that the summaries go (children may then run past the edges, but the idea itself stays in
   * view). Nothing selected: nothing.
   */
  function zoomToSelection() {
    var d = selectedLayout();
    if (!d) return false;
    return zoomToBox(layoutBox([d].concat(d.children || [])), Model.SELECT_SCALE, Model.SUMMARY_SCALE, true);
  }

  /** Whether a key typed into `el` belongs to it (a form field), not to the map's zoom keys. */
  function typingInto(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = String(el.tagName).toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!el.isContentEditable;
  }

  var ZOOM_KEYS = {
    "+": function () { zoomBy(ZOOM_STEP); },
    "=": function () { zoomBy(ZOOM_STEP); },
    "-": function () { zoomBy(1 / ZOOM_STEP); },
    "0": function () { zoomFit(); },
    "f": function () { zoomToSelection(); },
    "F": function () { zoomToSelection(); }
  };

  /** + / = zoom in, - zoom out, 0 fit, F zoom to the selection; never while typing into a field. */
  function onZoomKey(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    if (!hasOwn.call(ZOOM_KEYS, event.key) || typingInto(event.target)) return;
    event.preventDefault();
    ZOOM_KEYS[event.key]();
  }

  // ---- the peek: the selected card raised, with its whole title and up to 5 lines of summary ----

  /**
   * (Re)build the peek of the selected idea, or remove it (no selection, or the idea is not on the
   * map). It lives in its own layer above every card, ignores the pointer (clicks reach the cards
   * below) and is never saved anywhere.
   */
  function renderPeek() {
    dom.peek.selectAll("*").remove();
    var d = selectedLayout();
    if (!d) return;
    var node = state.byId.get(d.data);
    var fields = (node && node.fields) || {};
    var kind = str(fields.kind);
    var stage = state.stages.get(d.data) || "not-started";
    var g = dom.peek.append("g").attr("class", "peek").attr("data-id", d.data)
      .attr("data-kind", kind).attr("data-status", str(fields.status))
      .attr("data-stage", stage).attr("data-confidence", Model.confidenceOf(node));
    var layout = peekLayoutNow();
    var shadow = g.append("rect").attr("class", "peek-shadow").attr("x", 1).attr("y", 3).attr("rx", 10);
    var card = g.append("rect").attr("class", "peek-card").attr("rx", 10);
    var height = drawPeekText(g, layout.width, oneLine(fields.title) || d.data, kind, state.orphans.has(d.data),
      str(fields.summary), settledStage(stage));
    [shadow, card].forEach(function (r) { r.attr("width", layout.width).attr("height", height); });
    g.datum({ w: layout.width, h: height });
    movePeek(g, d, layout);
  }

  /** The peek's width and extra scale for the current zoom and map width (Model.peekLayout). */
  function peekLayoutNow() {
    return Model.peekLayout(d3.zoomTransform(dom.svg.node()).k, dom.svg.node().clientWidth, PEEK);
  }

  /**
   * The peek's title (with the "⚠", "?" and "✓" marks) and summary lines, each set with textContent, in a peek
   * `width` units wide. -> its height.
   */
  function drawPeekText(g, width, title, kind, orphan, summary, settled) {
    var x = PEEK.pad;
    var y = PEEK.pad + PEEK.titleStep / 2;
    if (orphan) x = drawMark(g, "warn", "⚠", x, y);
    if (kind === "question") x = drawMark(g, "qmark", "?", x, y);
    if (settled) x = drawMark(g, "check", "✓", x, y);
    var titleLines = Model.wrapText(title, width - PEEK.pad - x, measureWith(FONTS.title), PEEK.titleLines);
    titleLines.forEach(function (line, i) {
      appendText(g, "peek-title", FONTS.title, x, y + i * PEEK.titleStep, line);
    });
    var bottom = PEEK.pad + titleLines.length * PEEK.titleStep;
    var lines = Model.wrapText(summary, width - 2 * PEEK.pad, measureWith(FONTS.peek), PEEK.summaryLines);
    if (!lines.length) return bottom + PEEK.pad;
    var text = g.append("text").attr("class", "peek-summary").attr("font-size", FONTS.peek.size)
      .attr("font-weight", FONTS.peek.weight);
    bottom += PEEK.gap;
    lines.forEach(function (line, i) {
      text.append("tspan").attr("x", PEEK.pad).attr("y", bottom + (i + 0.5) * PEEK.summaryStep).attr("dy", "0.35em")
        .text(line);
    });
    return bottom + lines.length * PEEK.summaryStep + PEEK.pad;
  }

  /** Whether a pointer event happened over the peek (which itself ignores the pointer). */
  function overPeek(event) {
    var peek = dom.peek.select("g.peek").node();
    if (!peek) return false;
    var r = peek.getBoundingClientRect();
    return event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
  }

  /**
   * Fit the peek to the current zoom and map size: rewrapped when its width must change (Model.peekLayout),
   * else only moved (movePeek).
   */
  function positionPeek() {
    var g = dom.peek.select("g.peek");
    var d = g.empty() ? null : selectedLayout();
    if (!d) return;
    var layout = peekLayoutNow();
    if (layout.width !== g.datum().w) renderPeek();
    else movePeek(g, d, layout);
  }

  /**
   * Put the peek over its card, at its on-screen size (`layout.scale`), moved into the visible part of the
   * map where it can (Model.placePeek), always covering the card's corner.
   */
  function movePeek(g, d, layout) {
    var size = g.datum();
    var t = d3.zoomTransform(dom.svg.node());
    var s = layout.scale;
    var svgNode = dom.svg.node();
    var h = cardShape().h;
    var at = Model.placePeek(
      { x: d.y - 6, y: d.x - h / 2 - 6, w: CARD_W + 12, h: h + 12 },
      { w: size.w * s, h: size.h * s },
      { x0: -t.x / t.k, y0: -t.y / t.k, x1: (svgNode.clientWidth - t.x) / t.k, y1: (svgNode.clientHeight - t.y) / t.k },
      PEEK.margin / t.k);
    g.attr("transform", "translate(" + at.x + "," + at.y + ") scale(" + s + ")");
  }

  // ---- fold ----

  // Folding never touches the selection: an idea hidden inside a folded subtree stays open in the editor.
  function toggleFold(id) {
    if (state.folded.has(id)) state.folded.delete(id);
    else state.folded.add(id);
    render(); // no refit: the view stays where the user put it
  }

  // ---- selection ----

  /** Select an idea (null: none). The editor decides when: it first saves what it holds (see editorSelect). */
  function select(id) {
    return editorSelect(id === undefined ? null : id);
  }

  /** Highlight `id` on the map; only the editor calls this, once it shows that idea. */
  function setSelected(id) {
    state.selected = id;
    if (id !== null) markSeen([id]); // opened: no longer NEW
    applyNodeClasses(); // classes only: no card is rebuilt
    renderPeek();
    dom.zoomSel.property("disabled", id === null);
  }

  // ---- banner ----

  /**
   * Set (text) or clear (null) the message of one banner kind; the highest-priority one shows.
   * `actions` are buttons: [{id, label, title, onClick}]. The banner is only rebuilt when what it
   * shows changes, so polls re-setting the same message never steal focus from its buttons.
   */
  function setBanner(kind, text, detail, actions) {
    var old = banners[kind];
    if (!text) {
      delete banners[kind];
    } else if (actions || !old || old.actions || old.text !== text || old.detail !== (detail || "")) {
      banners[kind] = { text: text, detail: detail || "", actions: actions || null };
    }
    renderBanner(false);
  }

  /** Put the highest-priority banner in #banner; only when it changed, unless `force`. */
  function renderBanner(force) {
    var shown = BANNER_ORDER.filter(function (k) { return banners[k]; })[0];
    var entry = shown ? banners[shown] : null;
    if (entry === bannerShown && !force) return;
    bannerShown = entry;
    var el = dom.banner.node();
    el.textContent = "";
    if (!entry) {
      dom.banner.attr("hidden", "").attr("data-kind", null).attr("title", null);
      return;
    }
    dom.banner.attr("hidden", null).attr("data-kind", BANNER_DATA_KIND[shown] || shown)
      .attr("title", entry.detail || null);
    dom.banner.append("span").attr("class", "banner-text").text(entry.text);
    if (entry.actions) {
      var box = dom.banner.append("span").attr("class", "banner-actions");
      entry.actions.forEach(function (a) {
        box.append("button").attr("type", "button").attr("id", a.id).attr("title", a.title || null)
          .text(a.label).on("click", a.onClick);
      });
    }
  }

  /**
   * Show the current banner again, visibly: rebuilt (so screen readers announce it) and flashed.
   * For a user action that was refused because of what the banner says.
   */
  function flashBanner() {
    renderBanner(true);
    var el = dom.banner.node();
    if (el.hidden) return;
    el.classList.remove("flash");
    void el.offsetWidth; // restart the animation
    el.classList.add("flash");
  }

  /** Warnings are "<file name>: <reason>"; the banner names the files, the tooltip has the reasons. */
  function showSkipped(warnings) {
    if (!warnings.length) {
      setBanner("skipped", null);
      return;
    }
    var names = warnings.map(function (w) {
      var cut = String(w).indexOf(": ");
      return cut >= 0 ? String(w).slice(0, cut) : String(w);
    });
    setBanner("skipped", warnings.length + " file(s) skipped: " + names.join(", "), warnings.join("\n"));
  }

  // ---- polling ----

  /** One poll, then the next one POLL_MS after it finishes: requests never overlap. */
  async function poll() {
    var gen = state.writeGen;
    var result = null;
    try {
      result = await state.store.list();
    } catch (e) {
      setBanner("error", listErrorText(e));
    }
    try {
      // A write that ran (or still runs) while this list was in flight may or may not be in it,
      // so the answer could undo a save on the map or look like an external change: drop it.
      if (result && gen === state.writeGen && state.writing === 0) applyList(result);
    } finally {
      setTimeout(poll, POLL_MS);
    }
  }

  /** Why a list() failed, in the words of the mode (only server mode retries). */
  function listErrorText(e) {
    if (state.store.mode === "server") {
      var reason = e && e.status ? ": " + e.message : " (is it still running?)";
      return "Can’t reach the ideamap server" + reason + ". Retrying…";
    }
    return "Couldn’t read the ideas in this file (" + ((e && e.message) || e) + ").";
  }

  /** Take a fresh list from the store; redraw only when an idea was added, changed or removed. */
  function applyList(result) {
    var nodes = result.nodes;
    var next = new Map();
    nodes.forEach(function (n) { next.set(n.id, n); });
    var changed = [];
    var removed = 0;
    if (state.loaded) {
      next.forEach(function (n, id) {
        var old = state.byId.get(id);
        if (!old || old.mtime !== n.mtime) changed.push(id);
      });
      state.byId.forEach(function (_n, id) { if (!next.has(id)) removed++; });
    }
    var redraw = !state.loaded || state.stale || changed.length > 0 || removed > 0;

    state.nodes = nodes;
    state.byId = next;
    state.loaded = true;
    var focusChanged = takeFocusInfo(result); // tolerates a list without focus/project (standalone, older servers)
    takeHistoryServer(result);
    dom.slug.text(state.store.slug || "");
    document.title = state.store.slug ? state.store.slug + " · ideamap" : "ideamap";
    editorSync(); // before the redraw, so the map shows the selection the editor settled on
    syncSeen(); // which ideas are NEW (drawn by the redraw: a new idea always redraws)

    if (redraw) {
      markChanged(changed);
      if (!redrawMap()) return; // its error banner stays; state.stale makes the next poll retry
      replayChangedGlow(changed);
    } else if (focusChanged) {
      applyFocusMarks(); // only classes change: no redraw, no refit, selection and folds untouched
    }
    refreshFocusUi();
    if (!state.fitted && state.layout.length) state.fitted = zoomFit();
    setBanner("error", state.tree.root === null ? NO_ROOT_MESSAGE : null);
    showSkipped(result.warnings);
  }

  /**
   * Rebuild the tree from state.nodes and draw it. A failure (a bug, or data no one expected) must
   * not leave the map silently frozen: it shows an error banner and marks the map stale, so the
   * next poll redraws even when nothing changed. -> whether it worked.
   */
  function redrawMap() {
    try {
      state.tree = Model.buildTree(state.nodes);
      state.orphans = new Set(state.tree.orphans);
      state.folded.forEach(function (id) { if (!state.byId.has(id)) state.folded.delete(id); });
      if (fx.focus !== null && !state.byId.has(fx.focus)) fx.focus = null; // e.g. deleted from the editor
      computeReview();
      computeStages();
      render();
      refreshFocusUi(); // the focused idea's title may have changed
      updateReviewUi(); // the queue follows every redraw: no timer of its own
      state.stale = false;
      return true;
    } catch (e) {
      state.stale = true;
      if (window.console) console.error(e);
      setBanner("error", "Couldn’t draw the map (" + ((e && e.message) || e) + "). Retrying…");
      return false;
    }
  }

  function markChanged(ids) {
    if (!ids.length) return;
    var until = Date.now() + CHANGED_MS;
    ids.forEach(function (id) { state.changedUntil.set(id, until); });
    setTimeout(expireChanged, CHANGED_MS + 20);
  }

  function expireChanged() {
    var now = Date.now();
    state.changedUntil.forEach(function (until, id) { if (until <= now) state.changedUntil.delete(id); });
    applyNodeClasses();
  }

  // A node changed again while still glowing keeps its class, so restart the fade by hand.
  function replayChangedGlow(ids) {
    ids.forEach(function (id) {
      dom.nodes.selectAll("g.node").filter(function (d) { return d.data === id; }).each(function () {
        this.classList.remove("changed");
        void this.getBoundingClientRect(); // flush styles so the animation starts over
        this.classList.add("changed");
      });
    });
  }

  // ---- local node updates (what the app itself wrote) ----

  /** Run one store write, counted so polls that overlap it are dropped (see poll). */
  function runWrite(write) {
    state.writing++;
    state.writeGen++;
    return Promise.resolve().then(write).finally(function () {
      state.writing--;
      state.writeGen++;
    });
  }

  /** Put a node the store just returned into the local list (replacing its old copy) and redraw. */
  function putNode(node) {
    var found = false;
    state.nodes = state.nodes.map(function (n) {
      if (n.id !== node.id) return n;
      found = true;
      return node;
    });
    if (!found) state.nodes = state.nodes.concat([node]);
    state.byId.set(node.id, node);
    redrawMap();
  }

  function dropNodes(ids) {
    var gone = new Set(ids);
    state.nodes = state.nodes.filter(function (n) { return !gone.has(n.id); });
    gone.forEach(function (id) { state.byId.delete(id); });
    redrawMap();
  }

  /** The idea `id` hangs under on the map (orphans hang under the root), or null. */
  function treeParent(id) {
    var found = null;
    state.byId.forEach(function (_node, candidate) {
      if (found === null && kidsOf(candidate).indexOf(id) >= 0) found = candidate;
    });
    return found;
  }

  /* ===== editor ===== */
  /*
   * The panel for the selected idea. It reads and writes only through state.store, so any store
   * works (one that ignores mtimes simply never reports a conflict). Rules that keep text safe:
   *  - The user's text is never replaced while it has unsaved edits. A poll that finds the file
   *    changed, or a save answered with a conflict, raises the conflict banner instead; only
   *    "Reload", on the user's word, discards their text.
   *  - At most one save runs at a time. Later requests wait for it, then re-check what is still
   *    unsaved, so blur and Ctrl+S together never send two PUTs with the same (stale) mtime.
   *  - The editor leaves an idea (another selection, a new child) only after its edits are
   *    saved; a failed save keeps the editor where it is, with a banner saying why.
   *  - A save the server refused (e.g. 400) is not re-sent automatically: only a change to the
   *    text or an explicit Ctrl/Cmd+S sends it again.
   *  - Every save the user makes also sets the idea's `reviewed` to now (they have just looked at it),
   *    except the root's: its `reviewed` is the brainstorm's baseline ("Mark all reviewed"), which an
   *    edit of the topic must not move. "Mark reviewed" is a save of the shown idea that is sent even
   *    without a text change; it never marks any other idea (see save()).
   */

  var STATUSES = ["open", "chosen", "rejected", "parked"];
  var NEW_TITLE = "New idea";
  var KIND_LABELS = { topic: "Topic", question: "Question", option: "Option" };
  var CONFIDENCES = ["", "low", "medium", "high"];
  var VALUE_KEYS = ["title", "status", "confidence", "summary", "details", "notes"];
  var PREVIEW_HEAD = "<!doctype html><html><head><meta charset=\"utf-8\">" +
    // no network from the preview: shared files must not be able to load remote images (tracking)
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:\">" +
    "<meta name=\"color-scheme\" content=\"light dark\">" +
    "<style>body{font:14px/1.5 system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;margin:12px 14px;" +
    "overflow-wrap:anywhere}pre{white-space:pre-wrap}img{max-width:100%}" +
    "hr{border:0;border-top:1px solid rgba(128,128,128,.45);margin:18px 0}</style></head><body>";

  var ed = {
    id: null,          // the idea shown, or null (the empty prompt)
    base: null,        // that idea as last loaded or saved: "unsaved" is measured against it
    inflight: null,    // the running save (a promise that never rejects), or null
    conflict: null,    // the file's current version while the conflict banner is up
    failed: null,      // the values of the last save that failed (not a conflict)
    failedReason: "",  // and why, for its banner
    gone: false,       // the idea was deleted on disk while the editor had unsaved edits
    busy: false,       // an add or delete is running
    preview: false,    // the Markdown preview replaces the details/notes textareas
    switchToken: 0,    // the latest selection request (an older one that waited on a save gives up)
    valuesFor: null    // the idea whose text the fields hold; differs from id only while loadEditor switches
  };
  var edDom = {};

  /** A new element with constant attributes and (constant) text. */
  function h(tag, attrs, text) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) { el.setAttribute(key, attrs[key]); });
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function buildEditor() {
    var aside = dom.editor.node();
    edDom.empty = aside.appendChild(h("p", { class: "editor-empty" }, "Select an idea on the map to see and edit it."));
    var form = edDom.form = aside.appendChild(h("form", { class: "editor-form", hidden: "", novalidate: "" }));

    var head = form.appendChild(h("div", { class: "editor-head" }));
    edDom.kind = head.appendChild(h("span", { class: "editor-kind" }));
    edDom.file = head.appendChild(h("span", { class: "editor-file" }));
    edDom.saveState = head.appendChild(h("span", { id: "save-state", class: "save-state", role: "status" }));

    edDom.title = labelled(form, "Title", h("input", { type: "text", id: "f-title", autocomplete: "off", placeholder: "Untitled idea" }));
    edDom.status = labelled(form, "Status", h("select", { id: "f-status" }));
    var reviewRow = form.appendChild(h("div", { class: "review-row" }));
    edDom.confidence = labelled(reviewRow, "Confidence", h("select", { id: "f-confidence" }));
    var reviewBox = reviewRow.appendChild(h("div", { class: "review-box" }));
    edDom.reviewedState = reviewBox.appendChild(h("span", { id: "reviewed-state", class: "reviewed-state" }));
    edDom.reviewBtn = reviewBox.appendChild(h("button", { type: "button", id: "btn-reviewed" }, "Mark reviewed"));
    edDom.summary = labelled(form, "Summary", h("textarea", {
      id: "f-summary", rows: "2", autocomplete: "off", placeholder: "A sentence or two, shown on the map"
    }));

    var bodyHead = form.appendChild(h("div", { class: "editor-body-head" }));
    bodyHead.appendChild(h("span", { class: "editor-section" }, "Details & notes"));
    edDom.previewBtn = bodyHead.appendChild(h("button", {
      type: "button", id: "btn-preview", "aria-pressed": "false", title: "Show details and notes as formatted text"
    }, "Preview"));
    edDom.texts = form.appendChild(h("div", { class: "editor-texts" }));
    buildDetails(edDom.texts); // the section boxes, their raw-Markdown twin (#f-details) and History
    edDom.notes = labelled(edDom.texts, "Notes", h("textarea", {
      id: "f-notes", rows: "5", placeholder: "Your own notes (Markdown). Claude reads them but never edits them."
    }));
    edDom.preview = form.appendChild(h("iframe", {
      id: "preview", sandbox: "", title: "Preview of details and notes", hidden: ""
    }));

    edDom.actions = form.appendChild(h("div", { class: "editor-actions" }));
    edDom.addQuestion = edDom.actions.appendChild(h("button", {
      type: "button", id: "btn-add-question", title: "Add a question under this idea"
    }, "+ Question"));
    edDom.addOption = edDom.actions.appendChild(h("button", {
      type: "button", id: "btn-add-option", title: "Add an option under this idea"
    }, "+ Option"));
    edDom.actions.appendChild(h("span", { class: "spacer" }));
    edDom.deleteBtn = h("button", { type: "button", id: "btn-delete", title: "Delete this idea and everything under it" }, "Delete…");
    edDom.confirm = null;
    buildFocusActions(form); // server mode only

    form.addEventListener("submit", function (event) { // Enter in a one-line field
      event.preventDefault();
      save(true);
    });
    form.addEventListener("change", function () { save(false); });
    form.addEventListener("focusout", function () { save(false); });
    form.addEventListener("input", function (event) {
      autoGrow(event.target);
      if (ed.conflict) showConflictBanner();
      showSaveState();
    });
    edDom.summary.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault(); // one line in the file: Enter saves (as in the one-line field it was), Shift+Enter does nothing
      if (!event.shiftKey) save(true);
    });
    edDom.summary.addEventListener("input", function () {
      var box = edDom.summary;
      if (!/\n/.test(box.value)) return; // a pasted line break becomes a space: same length, so the caret stays
      var from = box.selectionStart;
      var to = box.selectionEnd;
      box.value = box.value.replace(/\n/g, " ");
      box.setSelectionRange(from, to);
    });
    edDom.previewBtn.addEventListener("click", togglePreview);
    edDom.addQuestion.addEventListener("click", function () { addChild("question"); });
    edDom.addOption.addEventListener("click", function () { addChild("option"); });
    edDom.deleteBtn.addEventListener("click", openConfirm);
    edDom.reviewBtn.addEventListener("click", function () {
      var id = ed.id;
      markReviewed().then(function (ok) {
        if (!ok && ed.id === id) refused();
      });
    });
    document.addEventListener("keydown", function (event) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key).toLowerCase() === "s") {
        event.preventDefault(); // never the browser's "save page" dialog
        if (state.store.mode === "standalone") saveFile(); // the editor's text, then the file
        else save(true);
      }
    });
    // Closing or hiding the tab fires no blur: save what is there, and warn while it is unsaved.
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") save(false);
    });
    window.addEventListener("beforeunload", function (event) {
      flushBackup(); // standalone: a crash or "Leave" after this still finds the edits
      if (ed.inflight || ed.conflict || isDirty() || state.store.isDirty()) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
  }

  /** A labelled field: <div class="field"><label for=id>…</label>control</div> -> control. */
  function labelled(parent, label, control) {
    var box = parent.appendChild(h("div", { class: "field" }));
    box.appendChild(h("label", { for: control.id }, label));
    return box.appendChild(control);
  }

  // -- values: what the editor holds vs. what the idea holds --

  /** Details/notes as the server stores them: \n line breaks, no leading or trailing blank lines. */
  function bodyText(text) {
    return str(text).replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
  }

  function editorValues() {
    return {
      title: Model.cleanValue(edDom.title.value),
      status: edDom.status.value,
      confidence: edDom.confidence.value,
      summary: Model.cleanValue(edDom.summary.value),
      details: bodyText(composeDetails()),
      notes: bodyText(edDom.notes.value)
    };
  }

  function nodeValues(node) {
    var fields = (node && node.fields) || {};
    return {
      title: Model.cleanValue(str(fields.title)),
      status: str(fields.status),
      confidence: str(fields.confidence),
      summary: Model.cleanValue(str(fields.summary)),
      details: bodyText(node && node.details),
      notes: bodyText(node && node.notes)
    };
  }

  function sameValues(a, b) {
    return VALUE_KEYS.every(function (key) { return a[key] === b[key]; });
  }

  function isDirty() {
    return ed.id !== null && ed.base !== null && !sameValues(editorValues(), nodeValues(ed.base));
  }

  /** The change to send: all of the idea's fields (unknown keys kept) with the editor's values. */
  function buildChange(base, values) {
    var fields = {};
    var stored = base.fields || {};
    var old = nodeValues(base);
    function put(key, value) {
      putField(fields, key, value);
    }
    Object.keys(stored).forEach(function (key) { put(key, stored[key]); });
    ["title", "status", "confidence", "summary"].forEach(function (key) {
      // a key the file lacks is only added when the user set it (an empty status would be refused)
      if (hasOwn.call(fields, key) || values[key] !== old[key]) put(key, values[key]);
    });
    return { fields: fields, details: values.details, notes: values.notes };
  }

  /** Set a field of a fields object; defineProperty, so a field named "__proto__" is just a field. */
  function putField(fields, key, value) {
    Object.defineProperty(fields, key, { value: value, enumerable: true, writable: true, configurable: true });
  }

  function setValue(control, value) {
    if (control.value !== value) control.value = value; // unchanged fields keep their caret
  }

  function setStatusOptions(current) {
    setSelectOptions(edDom.status, STATUSES, current, "(none)");
  }

  /** The options of `select`: `known`, plus `current` when it is not one of them; then select `current`. */
  function setSelectOptions(select, known, current, blankLabel) {
    var options = known.indexOf(current) >= 0 ? known : known.concat([current]);
    var have = Array.prototype.map.call(select.options, function (o) { return o.value; });
    if (have.join("\n") !== options.join("\n")) {
      select.textContent = "";
      options.forEach(function (value) {
        // a hand-written value the app does not know stays selectable, so saving keeps it
        select.appendChild(h("option", { value: value }, value || blankLabel));
      });
    }
    setValue(select, current);
  }

  /** Show `node`'s values (all of them, or only `keys`) in the fields. */
  function fillFields(node, keys) {
    var fields = node.fields || {};
    var raw = {
      title: str(fields.title), status: str(fields.status), confidence: str(fields.confidence),
      summary: str(fields.summary), details: str(node.details), notes: str(node.notes)
    };
    (keys || VALUE_KEYS).forEach(function (key) {
      if (key === "status") setStatusOptions(raw.status);
      else if (key === "confidence") setSelectOptions(edDom.confidence, CONFIDENCES, raw.confidence, "(not set)");
      else if (key === "details") fillDetails(raw.details);
      else setValue(edDom[key], raw[key]);
    });
    autoGrow(edDom.summary);
    if (ed.preview) updatePreview();
  }

  // -- showing an idea --

  /**
   * Make the editor show `id` (null: the empty prompt), dropping whatever state it had.
   *
   * Hiding, disabling, removing or refilling a focused control can fire blur/focusout (and so a
   * save) synchronously, in the middle of the switch. So, while ed.id/ed.base and the fields still
   * all describe the old idea: the focus leaves the editor (a save that blur triggers runs against
   * the old idea with its own text), and the controls this switch would hide go. Only then does the
   * state switch; and until the fields hold the new idea's values, ed.valuesFor (whose text the
   * fields hold) differs from ed.id, so save() refuses to send anything (see there).
   */
  function loadEditor(id) {
    var node = id === null ? null : state.byId.get(id) || null;
    releaseEditorFocus();
    closeConfirm();
    hideStartCommand();
    ed.valuesFor = null; // from here until fillFields below, the fields belong to no idea
    ed.id = node ? id : null;
    ed.base = node;
    ed.conflict = null;
    ed.failed = null;
    ed.gone = false;
    setBanner("conflict", null);
    setBanner("editor", null);
    setBanner("merged", null);
    setSelected(ed.id);
    setLocked(false);
    edDom.empty.hidden = node !== null;
    edDom.form.hidden = node === null;
    updateFocusActions();
    resetHistory(); // no history of the old idea is shown, and a fetch still running for it is ignored
    if (!node) return;
    var kind = str(node.fields && node.fields.kind);
    edDom.kind.textContent = hasOwn.call(KIND_LABELS, kind) ? KIND_LABELS[kind] : kind || "Idea";
    edDom.file.textContent = id + ".md";
    edDom.file.title = id + ".md";
    fillFields(node);
    ed.valuesFor = id; // the fields now hold this idea's text
    growAll();
    loadHistory(id);
    if (id === ROOT_ID) edDom.deleteBtn.remove(); // the root cannot be deleted: no button at all
    else edDom.actions.appendChild(edDom.deleteBtn);
    showSaveState();
  }

  /** Move the keyboard focus out of the editor (firing its blur/focusout, and so its save, now). */
  function releaseEditorFocus() {
    var active = document.activeElement;
    if (active && active !== document.body && dom.editor.node().contains(active) && typeof active.blur === "function") {
      active.blur();
    }
  }

  /**
   * The selection entry point. With nothing unsaved the editor switches at once; otherwise it
   * saves first and only switches when that worked (a conflict or error keeps it, and the map
   * selection, on the idea that still has the user's text). -> promise of whether it switched.
   */
  function editorSelect(id) {
    if (id === ed.id && !ed.gone) {
      setSelected(id);
      return Promise.resolve(true);
    }
    var token = ++ed.switchToken;
    if (ed.id === null || ed.gone || (!ed.inflight && !ed.conflict && !isDirty())) {
      loadEditor(id);
      return Promise.resolve(true);
    }
    // Choosing another idea is the user asking for this one to be saved: an explicit retry, even
    // of a save that failed before (Ruling 7 forbids only retries the user did not ask for).
    return save(true).then(function (saved) {
      if (token !== ed.switchToken) return false; // a newer selection took over
      if (!saved) {
        setSelected(ed.id);
        refused();
        return false;
      }
      loadEditor(id);
      return true;
    });
  }

  /** A selection change or Add the editor could not allow: say why again, never silently. */
  function refused() {
    if (ed.failed && !ed.conflict && !ed.gone) showFailedBanner();
    flashBanner();
  }

  /** After a poll: follow changes on disk without ever replacing unsaved text. */
  function editorSync() {
    if (ed.id === null || ed.inflight || ed.busy) return;
    var node = state.byId.get(ed.id);
    if (!node) {
      if (ed.gone) return;
      if (ed.conflict || isDirty()) markGone();
      else loadEditor(null);
      return;
    }
    if (ed.gone) { // the file is back (e.g. restored by git): pick up from there
      ed.gone = false;
      setLocked(false);
      setBanner("editor", null);
      updateFocusActions();
    }
    if (ed.conflict) {
      if (node.mtime !== ed.conflict.mtime) setConflict(node); // Reload / Keep mine use the newest
      return;
    }
    if (node.mtime === ed.base.mtime) return;
    if (isDirty()) {
      setConflict(node);
    } else {
      ed.base = node;
      fillFields(node);
      showSaveState();
    }
  }

  // -- saving --

  /**
   * Save the editor's values if they differ from the idea's. `explicit` (Ctrl/Cmd+S, Enter)
   * also re-sends a save that failed before. `markFor` ("Mark reviewed"): the idea that must be
   * marked; the save is sent even without a change, and only while the editor still shows that
   * idea. Every save sets `reviewed` (see the editor's rules). -> promise of whether the editor
   * is now clean.
   */
  async function save(explicit, markFor) {
    while (ed.inflight) await ed.inflight; // one PUT at a time (no await between here and the PUT)
    var marking = markFor !== undefined;
    if (marking && markFor !== ed.id) return false; // the editor moved on: never mark another idea
    if (ed.id === null) return true;
    // A blur fired while loadEditor switches ideas: the fields still hold another idea's text, and
    // sending it would write that text into this idea's file. Never send it.
    if (ed.valuesFor !== ed.id) return false;
    if (ed.conflict || ed.gone || !ed.base) return false;
    var values = editorValues();
    if (!marking && sameValues(values, nodeValues(ed.base))) {
      showSaveState();
      return true;
    }
    if (!marking && !explicit && ed.failed && sameValues(values, ed.failed)) return false;
    var id = ed.id;
    var base = ed.base;
    var change = buildChange(base, values);
    if (marking || id !== ROOT_ID) putField(change.fields, "reviewed", Model.nowIso());
    ed.inflight = runWrite(function () { return state.store.update(id, change, base.mtime); })
      .then(function (node) { saved(id, values, node); }, function (err) { saveFailed(id, values, err); })
      .catch(function (err) { saveFailed(id, values, err); })
      .finally(function () {
        ed.inflight = null;
        showSaveState();
      });
    showSaveState();
    await ed.inflight;
    return ed.id === id && !ed.conflict && !ed.failed && !ed.gone && !isDirty();
  }

  function saved(id, values, node) {
    if (!node || typeof node !== "object" || node.id !== id) {
      saveFailed(id, values, new Error("unexpected answer from the store"));
      return;
    }
    putNode(node); // the response replaces the local copy (and its mtime)
    if (ed.id !== id) return;
    ed.base = node; // text typed while the save ran stays in the fields, still unsaved
    ed.failed = null;
    setBanner("editor", null);
    setBanner("merged", null); // a Keep mine notice lasts until the next save (Keep mine shows it after its own)
    // the boxes now show the saved text's sections (a Work log typed into the new box is a section now, so
    // emptying it keeps its heading); only when nothing was typed while the save ran
    if (!bx.raw && editorValues().details === nodeValues(node).details) fillDetails(str(node.details));
  }

  function saveFailed(id, values, err) {
    if (ed.id !== id) return;
    if (err && err.conflict && err.current) {
      setConflict(err.current);
      return;
    }
    if (err && err.status === 404) {
      markGone();
      return;
    }
    ed.failed = values;
    ed.failedReason = (err && err.message) || String(err);
    showFailedBanner();
  }

  /** The refused-save banner: why, how to retry, and a way out that drops the unsaved edits. */
  function showFailedBanner() {
    var verb = state.store.mode === "standalone" ? "apply" : "save";
    setBanner("editor", "Couldn’t " + verb + " “" + shownTitle() + "”: " + ed.failedReason +
      ". Your text is still in the editor. Press Ctrl/Cmd+S to retry.", "", [
      { id: "btn-discard", label: "Discard my changes", title: "Put back the last saved version of this idea", onClick: discardChanges }
    ]);
  }

  /** Drop the unsaved edits: the fields show the idea as last loaded or saved. Stays on the idea. */
  function discardChanges() {
    if (ed.id === null || !ed.base || ed.inflight || ed.conflict || ed.gone) return;
    ed.failed = null;
    ed.failedReason = "";
    setBanner("editor", null);
    fillFields(ed.base);
    showSaveState();
  }

  function shownTitle() {
    return Model.cleanValue(edDom.title.value) || (ed.base && nodeValues(ed.base).title) || ed.id || "";
  }

  // -- conflicts --

  var KEEP_MINE_RULE = "Keep mine saves your changes; sections you did not edit take the file’s version. Where you and " +
    "the file both changed a section, your version is kept and the notice tells you which.";
  var KEEP_MINE_AMBIGUOUS = "This idea repeats a heading, so your changes and the file’s changes to the details cannot be " +
    "combined automatically: Keep mine replaces the file’s details with yours; Reload drops yours.";

  var KEEP_MINE_TIP = "Save your changes; keep the file’s changes to the sections you did not edit";
  var KEEP_MINE_AMBIGUOUS_TIP = "Save your changes; your details replace the file’s details";

  function setConflict(current) {
    ed.conflict = current;
    setBanner("merged", null); // an older Keep mine notice is about another version of the file
    showConflictBanner();
    showSaveState();
  }

  /** The conflict banner: what Keep mine will do, in plain words (again while the user types: the headings may change). */
  function showConflictBanner() {
    var current = ed.conflict;
    if (!current) return;
    var ambiguous = Model.mergeDetailsReport(nodeValues(ed.base).details, editorValues().details, nodeValues(current).details).ambiguous;
    var text = "“" + shownTitle() + "” changed on disk while you were editing it. " + (ambiguous ? KEEP_MINE_AMBIGUOUS : KEEP_MINE_RULE);
    if (banners.conflict && banners.conflict.text === text && banners.conflict.version === current) return; // unchanged: not rebuilt
    setBanner("conflict", text, "Reload shows the file and drops your edits.", [
        { id: "conflict-reload", label: "Reload", title: "Drop your edits and show the file as it is now", onClick: conflictReload },
        { id: "conflict-keep", label: "Keep mine", title: ambiguous ? KEEP_MINE_AMBIGUOUS_TIP : KEEP_MINE_TIP, onClick: conflictKeep }
      ]);
    banners.conflict.version = current;
  }

  function conflictReload() {
    var current = ed.conflict;
    if (!current || ed.id === null) return;
    ed.conflict = null;
    ed.failed = null;
    ed.base = current;
    setBanner("conflict", null);
    setBanner("editor", null);
    fillFields(current);
    showSaveState();
  }

  /**
   * Keep the user's version: what they changed wins, what they left alone takes the file's
   * current value (so an unrelated edit made on disk survives), then save against its mtime.
   */
  function conflictKeep() {
    var current = ed.conflict;
    if (!current || ed.id === null) return;
    var old = nodeValues(ed.base);
    var mine = editorValues();
    var theirs = nodeValues(current);
    var untouched = VALUE_KEYS.filter(function (key) { return mine[key] === old[key] && theirs[key] !== old[key]; });
    // the details, section by section: the sections the user did not edit take the file's version
    // (a repeated heading: ambiguous, and merged.text is the user's details, whole)
    var merged = Model.mergeDetailsReport(old.details, mine.details, theirs.details);
    var id = ed.id;
    ed.conflict = null;
    ed.failed = null;
    ed.base = current;
    setBanner("conflict", null);
    fillFields(current, untouched);
    if (untouched.indexOf("details") < 0 && merged.text !== mine.details) fillDetails(merged.text);
    var notice = mergeNotice(merged);
    save(true).then(function (clean) { // shown once this save is done; the next successful save clears it (saved())
      if (notice && clean && ed.id === id) {
        setBanner("merged", notice, "", [
          { id: "merged-dismiss", label: "OK", title: "Hide this message", onClick: function () { setBanner("merged", null); } }
        ]);
      }
    });
  }

  /** What Keep mine did to the file's details, when it replaced or dropped something there; else "". */
  function mergeNotice(merged) {
    if (merged.ambiguous) return "Kept your details; the file’s details were replaced.";
    var parts = [];
    if (merged.overwritten.length) parts.push("Kept your version of " + merged.overwritten.join(", ") + ": the file’s changes there were replaced.");
    if (merged.deleted.length) parts.push("Sections you deleted stay deleted, although the file changed them: " + merged.deleted.join(", ") + ".");
    return parts.join(" ");
  }

  /** The idea was deleted on disk while the editor held unsaved text: keep showing it, read-only. */
  function markGone() {
    ed.gone = true;
    ed.conflict = null;
    setBanner("conflict", null);
    closeConfirm();
    setLocked(true);
    setBanner("editor", "“" + shownTitle() + "” was deleted on disk. Your unsaved text is still in the editor: " +
      "copy what you need, then select another idea.");
    showSaveState();
    updateFocusActions();
  }

  function setLocked(locked) {
    // the section boxes too (and the ones built later take this state, see buildBox); the raw toggle stays
    // usable: it only swaps the view of the same text, which helps copying text out of a deleted idea
    [edDom.title, edDom.summary, edDom.details, edDom.notes].concat(boxControls()).forEach(function (c) { c.readOnly = locked; });
    edDom.status.disabled = locked;
    edDom.confidence.disabled = locked;
    setActionsDisabled(locked || ed.busy);
  }

  function setActionsDisabled(disabled) {
    [edDom.addQuestion, edDom.addOption, edDom.deleteBtn].forEach(function (b) { b.disabled = disabled; });
  }

  // In standalone mode an edit only reaches the map (the file is saved with the header's Save),
  // so the editor must not say "Saved" there.
  var SAVE_STATE_TEXT = {
    server: { ok: "Saved", busy: "Saving…", failed: "Not saved", dirty: "Unsaved changes" },
    standalone: { ok: "Up to date", busy: "Applying…", failed: "Not applied", dirty: "Editing" }
  };

  function showSaveState() {
    updateDirty();
    updateReviewControls();
    if (ed.id === null) return;
    var words = SAVE_STATE_TEXT[state.store.mode] || SAVE_STATE_TEXT.server;
    var text = words.ok;
    var kind = "ok";
    if (ed.gone) { text = "Deleted on disk"; kind = "error"; }
    else if (ed.conflict) { text = "Changed on disk"; kind = "error"; }
    else if (ed.inflight) { text = words.busy; kind = "busy"; }
    else if (ed.failed && sameValues(editorValues(), ed.failed)) { text = words.failed; kind = "error"; }
    else if (isDirty()) { text = words.dirty; kind = "dirty"; }
    edDom.saveState.textContent = text;
    edDom.saveState.setAttribute("data-state", kind);
  }

  // -- preview --

  function togglePreview() {
    ed.preview = !ed.preview;
    edDom.previewBtn.setAttribute("aria-pressed", ed.preview ? "true" : "false");
    edDom.previewBtn.textContent = ed.preview ? "Edit" : "Preview";
    edDom.previewBtn.title = ed.preview ? "Back to the text fields" : "Show details and notes as formatted text";
    edDom.texts.hidden = ed.preview;
    edDom.preview.hidden = !ed.preview;
    if (ed.preview) updatePreview();
    else edDom.preview.srcdoc = "";
  }

  /** The only HTML built from user text, and it goes only into the empty-sandbox iframe. */
  function updatePreview() {
    edDom.preview.srcdoc = PREVIEW_HEAD + markdown(composeDetails()) + "<hr>" + markdown(edDom.notes.value);
  }

  function markdown(text) {
    var marked = window.marked;
    if (marked && typeof marked.parse === "function") return marked.parse(text);
    return "<pre>" + text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</pre>";
  }

  // -- details: one labelled box per section, a Work log box, and the same text as one Markdown text --
  //
  // The boxes show the parts of Model.splitDetails(details); composeDetails() puts them back with
  // Model.joinDetails, so boxes nobody touched give back the very same text (no spurious save, no
  // reformatting) and editorValues() still holds ONE details string: isDirty, conflicts, polling and
  // save() do not know the boxes exist. A box shows its section's text without the blank lines around
  // it (Model.trimParts); those stay as they were. Each box is inside the form, so its change/focusout
  // saves like any field, and save()'s ed.valuesFor guard covers it; fillDetails rebuilds the boxes only
  // when the sections change (a poll that brings new text for the same sections just sets the values,
  // keeping the caret), and with ed.valuesFor cleared while it does, so a blur fired by a removed box
  // never saves half-built boxes.

  var OTHER_TEXT = "Other text";
  var FIELD_SIZING = !!(window.CSS && typeof window.CSS.supports === "function" && window.CSS.supports("field-sizing", "content"));

  var bx = {
    raw: false,      // "Edit as one Markdown text": #f-details replaces the boxes (not remembered; boxes by default)
    parts: null,     // Model.splitDetails of the text the boxes were filled from
    pre: null,       // the preamble's box {box, lead, trail}, or null when the preamble is blank
    boxes: [],       // one {box, lead, trail} per section, in order
    newLog: null,    // the Work log box of an idea that has none (typing into it appends one), else null
    shape: null,     // what the boxes were built for: rebuilt only when this changes
    seq: 0           // for unique box ids
  };

  function buildDetails(parent) {
    var field = parent.appendChild(h("div", { class: "field details-field" }));
    var head = field.appendChild(h("div", { class: "details-head" }));
    head.appendChild(h("span", { id: "details-label", class: "field-label" }, "Details"));
    edDom.rawBtn = head.appendChild(h("button", {
      type: "button", id: "btn-raw", title: "Show the details as one Markdown text, headings included"
    }, "Edit as one Markdown text"));
    edDom.boxes = field.appendChild(h("div", { id: "detail-boxes", class: "detail-boxes", role: "group", "aria-labelledby": "details-label" }));
    edDom.details = field.appendChild(h("textarea", {
      id: "f-details", rows: "8", hidden: "", "aria-labelledby": "details-label", placeholder: "The idea in full (Markdown)"
    }));
    buildHistory(field);
    edDom.rawBtn.addEventListener("click", toggleRaw);
    if (!FIELD_SIZING) window.addEventListener("resize", growAll);
  }

  /** The details the editor holds now: the raw text, or the boxes put back together. */
  function composeDetails() {
    if (bx.raw) return edDom.details.value;
    if (!bx.parts) return "";
    var parts = {
      preamble: bx.pre ? bx.pre.lead + bx.pre.box.value + bx.pre.trail : bx.parts.preamble,
      sections: bx.parts.sections.map(function (s, i) {
        var b = bx.boxes[i];
        return { heading: s.heading, raw: s.raw, body: b.lead + b.box.value + b.trail };
      })
    };
    var text = Model.joinDetails(parts);
    return bx.newLog ? Model.appendWorkLog(text, bx.newLog.value) : text;
  }

  /** Every section box (for setLocked). */
  function boxControls() {
    var list = bx.boxes.map(function (b) { return b.box; });
    if (bx.pre) list.unshift(bx.pre.box);
    if (bx.newLog) list.push(bx.newLog);
    return list;
  }

  /** Show `text` (an idea's details) in the raw text or the boxes. */
  function fillDetails(text) {
    if (bx.raw) {
      setValue(edDom.details, text);
      autoGrow(edDom.details);
    } else {
      fillBoxes(text);
    }
  }

  function boxesShape(parts, showPre, log, openFence) {
    return JSON.stringify([showPre, log, log < 0 && openFence, parts.sections.map(function (s) { return s.raw; })]);
  }

  function fillBoxes(text) {
    var parts = Model.splitDetails(text);
    var pre = Model.trimParts(parts.preamble);
    var showPre = pre.text !== "";
    var log = Model.workLogIndex(parts.sections);
    var shape = boxesShape(parts, showPre, log, Model.endsInOpenFence(text));
    if (shape === bx.shape && bx.parts) { // the same sections: new values only (an unchanged box keeps its caret)
      bx.parts = parts;
      if (bx.pre) setBox(bx.pre, pre);
      parts.sections.forEach(function (s, i) { setBox(bx.boxes[i], Model.trimParts(s.body)); });
      if (bx.newLog) setValue(bx.newLog, "");
      return;
    }
    rebuildBoxes(parts, pre, showPre, log, shape, Model.endsInOpenFence(text));
  }

  function setBox(entry, trimmed) {
    entry.lead = trimmed.lead;
    entry.trail = trimmed.trail;
    setValue(entry.box, trimmed.text);
    autoGrow(entry.box);
  }

  var LEGACY_NOTE = "This idea still uses the older heading “%s”; it is kept when you save, and Claude renames it when it " +
    "next edits the idea.";
  var NO_LOG_IN_FENCE = "The details end inside an unclosed code block; close it first (Edit as one Markdown text) to add a Work log.";

  function rebuildBoxes(parts, pre, showPre, log, shape, openFence) {
    var active = document.activeElement;
    var had = active && edDom.boxes.contains(active) ? {
      key: active.getAttribute("data-key"), log: active.classList.contains("detail-log"), value: active.value,
      from: active.selectionStart, to: active.selectionEnd, scroll: active.scrollTop
    } : null;
    var valuesFor = ed.valuesFor;
    ed.valuesFor = null; // removing a focused box can fire its blur (and a save): the boxes belong to no idea meanwhile
    try {
      edDom.boxes.textContent = "";
      bx.parts = parts;
      bx.shape = shape;
      bx.pre = null;
      bx.boxes = [];
      bx.newLog = null;
      if (showPre) {
        bx.pre = { box: buildBox(OTHER_TEXT, ["Text that is not under a ### heading."], "pre", ""), lead: pre.lead, trail: pre.trail };
        bx.pre.box.value = pre.text;
      }
      var seen = new Map();
      parts.sections.forEach(function (s, i) {
        var n = (seen.get(s.raw) || 0) + 1;
        seen.set(s.raw, n);
        var label = s.heading || "(untitled section)";
        var hints = [Model.sectionHint(s.heading)];
        var extra = "";
        if (i === log) { // the Work log box
          label = Model.WORK_LOG;
          extra = " box-worklog";
          if (s.heading.toLowerCase() !== Model.WORK_LOG.toLowerCase()) hints.push(LEGACY_NOTE.replace("%s", s.heading));
        } else if (Model.sectionHint(s.heading) === Model.sectionHint(Model.WORK_LOG)) { // another Work log section
          label = s.heading + " (another)";
          hints = ["Another section with a Work log heading: the map and Claude read the Work log box."];
        }
        var box = buildBox(label, hints, "s:" + n + ":" + s.raw, extra);
        var trimmed = Model.trimParts(s.body);
        box.value = trimmed.text;
        bx.boxes.push({ box: box, lead: trimmed.lead, trail: trimmed.trail });
      });
      if (log < 0) {
        bx.newLog = buildBox(Model.WORK_LOG, [openFence ? NO_LOG_IN_FENCE : Model.sectionHint(Model.WORK_LOG)], "log-new", " box-worklog");
        bx.newLog.disabled = openFence; // never appended inside the fence; the user's text is never changed to make room
      }
      boxControls().forEach(autoGrow);
    } finally {
      ed.valuesFor = valuesFor;
    }
    if (had) refocusBox(had);
  }

  /**
   * After a rebuild removed the focused box: focus the box with the same key (same caret), else the Work log
   * box, else the first box, so that keys typed next never reach the map's shortcuts through <body>.
   */
  function refocusBox(had) {
    var boxes = boxControls().filter(function (b) { return !b.disabled; });
    var same = boxes.filter(function (b) { return b.getAttribute("data-key") === had.key; })[0];
    var log = boxes.filter(function (b) { return b.classList.contains("detail-log"); })[0];
    var target = same || log || boxes[0];
    if (!target) return;
    target.focus({ preventScroll: true });
    if (same || (had.log && target === log && target.value === had.value)) { // the same text: the caret where it was
      target.setSelectionRange(had.from, had.to);
      target.scrollTop = had.scroll;
    } else {
      target.setSelectionRange(target.value.length, target.value.length);
    }
  }

  /** A labelled box (label and hint lines as text) appended to the boxes -> its textarea. */
  function buildBox(label, hints, key, extraClass) {
    var id = "box-" + (++bx.seq);
    var wrap = edDom.boxes.appendChild(h("div", { class: "field box" + extraClass }));
    wrap.appendChild(h("label", { for: id }, label));
    var box = h("textarea", { id: id, rows: "2", class: "detail-box" + (extraClass ? " detail-log" : ""), "data-key": key });
    var described = [];
    hints.filter(Boolean).forEach(function (hint, i) {
      var hintId = id + "-hint" + i;
      wrap.appendChild(h("p", { id: hintId, class: "box-hint" }, hint));
      described.push(hintId);
    });
    if (described.length) box.setAttribute("aria-describedby", described.join(" "));
    box.readOnly = edDom.title.readOnly; // the editor's locked state (setLocked)
    return wrap.appendChild(box);
  }

  /** Boxes <-> one Markdown text. The text goes across unchanged both ways (split, then join). */
  function toggleRaw() {
    // Hiding a focused box or text fires its blur (and a save) at once: let it go first, while the state still
    // matches the view, and let no save run while the view swaps (as loadEditor does).
    var active = document.activeElement;
    if (active && (edDom.boxes.contains(active) || active === edDom.details)) active.blur(); // (the button keeps its focus)
    var text = composeDetails(); // unsaved edits included
    var valuesFor = ed.valuesFor;
    ed.valuesFor = null;
    try {
      bx.raw = !bx.raw;
      // shown first, so that the boxes (or the text) are measured visible when they grow to their text
      edDom.boxes.hidden = bx.raw;
      edDom.details.hidden = !bx.raw;
      if (bx.raw) {
        edDom.details.value = text;
        edDom.details.readOnly = edDom.title.readOnly;
        autoGrow(edDom.details);
      } else {
        bx.shape = null; // always rebuilt: the text may have new sections now
        fillBoxes(text);
        boxControls().forEach(autoGrow);
      }
    } finally {
      ed.valuesFor = valuesFor;
    }
    // the label says what a click does next (no aria-pressed as well: a toggle says one or the other)
    edDom.rawBtn.textContent = bx.raw ? "Edit in boxes" : "Edit as one Markdown text";
    edDom.rawBtn.title = bx.raw ? "Back to one box per section" : "Show the details as one Markdown text, headings included";
    showSaveState();
  }

  /** Grow a textarea to its text where CSS field-sizing is not supported (capped by its max-height). */
  function autoGrow(el) {
    if (FIELD_SIZING || !el || el.tagName !== "TEXTAREA" || !el.getClientRects().length) return; // not shown: not measurable
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = (el.scrollHeight + el.offsetHeight - el.clientHeight) + "px";
  }

  /** Every editor textarea grown again (fallback browsers: after a resize, or the editor showing again). */
  function growAll() {
    if (FIELD_SIZING) return;
    [edDom.summary, edDom.details, edDom.notes].concat(boxControls()).forEach(autoGrow);
  }

  // -- history: the idea's dated History, read-only (server mode; `ideamap.py log` writes it) --
  //
  // Fetched when an idea is selected and again when the list is opened, never on a poll. A response for
  // an idea the editor no longer shows is dropped (a generation counter, like state.writeGen). Any failure
  // hides the list quietly; an older server, which has no history route (404 "not found"), is not asked
  // again. The memory store (a shared file) has no history(): the list never shows there.

  var HISTORY_EMPTY = "No history yet. Claude adds an entry after a substantive result.";
  var hs = { gen: 0, unsupported: false, routeServer: false };

  function buildHistory(parent) {
    edDom.history = parent.appendChild(h("details", { id: "history", class: "history", hidden: "" }));
    edDom.historyTitle = edDom.history.appendChild(h("summary", {}, "History"));
    edDom.historyEmpty = edDom.history.appendChild(h("p", { class: "history-empty", hidden: "" }, HISTORY_EMPTY));
    edDom.historyList = edDom.history.appendChild(h("ol", { class: "history-list" }));
    edDom.history.addEventListener("toggle", function () {
      if (edDom.history.open && ed.id !== null) loadHistory(ed.id);
    });
  }

  /**
   * A list() answer: does it come from a server with the history route (`historyRoute`: it sent `pluginDir`)? When a
   * poll first says so after an older server's 404 (the user restarted the server), History is offered again, once,
   * for the idea in the editor: no reload needed, and no retry while the server stays old.
   */
  function takeHistoryServer(result) {
    var routeServer = isObject(result) && result.historyRoute === true;
    if (routeServer && !hs.routeServer && hs.unsupported) {
      hs.unsupported = false;
      if (ed.id !== null && ed.valuesFor === ed.id) loadHistory(ed.id);
    }
    hs.routeServer = routeServer;
  }

  function historyAvailable() {
    return typeof state.store.history === "function" && !hs.unsupported;
  }

  /** Hide and empty the list; a fetch still running is ignored when it answers. */
  function resetHistory() {
    hs.gen++;
    edDom.history.hidden = true;
    edDom.historyList.textContent = "";
  }

  function loadHistory(id) {
    if (!historyAvailable()) return;
    var gen = ++hs.gen;
    state.store.history(id).then(function (result) {
      if (gen === hs.gen && ed.id === id) showHistory(result);
    }, function (err) {
      if (err && err.status === 404 && err.message === "not found") hs.unsupported = true; // a server without the route
      if (gen === hs.gen) {
        edDom.history.hidden = true;
        edDom.historyList.textContent = "";
      }
    });
  }

  function showHistory(result) {
    var entries = result.entries;
    var title = result.total > entries.length ? "History (" + entries.length + " of " + result.total + ")"
      : "History (" + entries.length + ")";
    edDom.historyTitle.textContent = title;
    edDom.historyEmpty.hidden = entries.length > 0;
    edDom.historyList.textContent = "";
    entries.forEach(function (e) {
      var item = edDom.historyList.appendChild(h("li", { class: "history-entry" }));
      var meta = item.appendChild(h("div", { class: "history-meta" }));
      meta.appendChild(h("span", { class: "history-time" }, e.time));
      if (e.commit) meta.appendChild(h("code", { class: "history-commit" }, e.commit));
      item.appendChild(h("div", { class: "history-text" }, e.text));
    });
    edDom.history.hidden = false;
  }

  // -- add and delete --

  /** Add a "New idea" child under the shown idea (its edits saved first) and open it. */
  async function addChild(kind) {
    if (ed.id === null || ed.busy || ed.gone) return;
    var parentId = ed.id;
    ed.busy = true;
    setActionsDisabled(true);
    try {
      if (!(await save(true))) { // an explicit retry, like a selection change (see editorSelect)
        if (ed.id === parentId) refused();
        return;
      }
      if (ed.id !== parentId) return;
      var node;
      try {
        node = await runWrite(function () { return state.store.create(parentId, kind, NEW_TITLE); });
        if (!node || typeof node.id !== "string") throw new Error("unexpected answer from the store");
      } catch (err) {
        setBanner("editor", "Couldn’t add an idea: " + ((err && err.message) || err) + ".");
        return;
      }
      unfoldPath(parentId);
      markSeen([node.id]); // the user made it: never NEW
      putNode(node);
      // text typed into the parent while the request ran is saved before the editor moves on
      if (!(await save(false)) || ed.id !== parentId) return;
      loadEditor(node.id);
      edDom.title.focus();
      edDom.title.select();
    } finally {
      ed.busy = false;
      setActionsDisabled(ed.gone);
    }
  }

  /** Unfold `id` and every idea above it, so a new child of `id` is visible. */
  function unfoldPath(id) {
    var seen = new Set();
    for (var at = id; at !== null && !seen.has(at); at = treeParent(at)) {
      seen.add(at);
      state.folded.delete(at);
    }
  }

  function openConfirm() {
    if (ed.id === null || ed.id === ROOT_ID || ed.busy || ed.gone) return;
    closeConfirm();
    var n = Model.descendants(state.tree, ed.id).length;
    var box = edDom.confirm = h("div", { id: "confirm", role: "alertdialog", "aria-label": "Confirm delete" });
    box.appendChild(h("p", {}, "Delete “" + shownTitle() + "” and " + n + " nested idea(s)?"));
    var buttons = box.appendChild(h("div", { class: "confirm-buttons" }));
    var no = buttons.appendChild(h("button", { type: "button", id: "confirm-no" }, "Cancel"));
    var yes = buttons.appendChild(h("button", { type: "button", id: "confirm-yes" }, "Delete"));
    no.addEventListener("click", function () {
      closeConfirm();
      edDom.deleteBtn.focus();
    });
    yes.addEventListener("click", confirmDelete);
    box.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        closeConfirm();
        edDom.deleteBtn.focus();
      }
    });
    edDom.form.appendChild(box);
    no.focus(); // the safe choice has the focus
  }

  function closeConfirm() {
    if (edDom.confirm) edDom.confirm.remove();
    edDom.confirm = null;
  }

  /** Delete the shown idea and its subtree (confirmed), then show its parent. */
  async function confirmDelete() {
    var id = ed.id;
    if (id === null || id === ROOT_ID || ed.busy) return;
    closeConfirm();
    ed.busy = true;
    setActionsDisabled(true);
    try {
      while (ed.inflight) await ed.inflight; // a running save finishes first
      if (ed.id !== id) return;
      var parent = treeParent(id);
      var deleted;
      try {
        deleted = await runWrite(function () { return state.store.remove(id); });
      } catch (err) {
        setBanner("editor", "Couldn’t delete “" + shownTitle() + "”: " + ((err && err.message) || err) + ".");
        return;
      }
      dropNodes(deleted.concat([id]));
      // The user moved on to another idea while the request ran: leave the editor (and its text) alone.
      if (ed.id !== id && deleted.indexOf(ed.id) < 0) return;
      // The user confirmed: unsaved edits (and a conflict) about these ideas go with them.
      ed.id = null;
      ed.base = null;
      loadEditor(parent !== null && state.byId.has(parent) ? parent : state.byId.has(ROOT_ID) ? ROOT_ID : null);
    } finally {
      ed.busy = false;
      setActionsDisabled(ed.gone);
    }
  }

  /* ===== focus and new terminal (server mode only) ===== */
  /*
   * The focus is the idea Claude works on next; the server keeps it per user, outside the
   * brainstorm (PUT/DELETE /api/focus), and list() reports it. The map marks the focused idea
   * (.focus, data-focus) and the path from the root down to it (.on-focus-path, data-onpath, and the
   * links between those ideas); the header chip names it. For the idea in the editor:
   *  - "Set focus" / "Clear focus" (store.setFocus / store.clearFocus), applied at once on success;
   *    a failure says the server's reason in its own banner slot (never the editor's).
   *  - 'Open "<title>" in a new terminal': a claude-cli:// link that opens Claude Code in the project
   *    with a first prompt typed in (not sent); "Copy start command": the same as a shell command, with
   *    `--plugin-dir` (when the server named the plugin this app belongs to) and `-n <title>`, shown in
   *    a read-only box to copy by hand when the clipboard is not available. The link cannot load a
   *    plugin, so with a known plugin a note says it must be installed and offers "Copy install command".
   * Nothing here exists unless the store has setFocus (a shared file's memory store has not), and
   * the terminal actions only when the server named a project and the brainstorm and the idea are
   * slugs (Model.starterPrompt). The idea's title goes in only through Model.sanitizeTitle (no hidden
   * or control characters, at most 60 characters), and every path and word is quoted by the model.
   * Polls move the marks without a redraw or refit and never touch the selection or the folds.
   */

  var COPIED_MS = 2000;
  var fx = {
    focus: null,        // the focused idea (always one the map has), or null
    project: null,      // the project folder from the last list(), or null
    pluginDir: null,    // the plugin this app belongs to, from the last list(), or null (older servers: no field)
    boxFor: null,       // what the read-only box shows: "start", "install" or null (hidden)
    busy: false,        // a Set/Clear focus request is running
    path: new Set(),    // focusPath() cache: the ids from the root to the focus...
    pathFor: null,      // ...for this focus...
    pathTree: null,     // ...in this tree
    copyTimer: null
  };
  var fxDom = {};

  function canFocus() {
    return !!state.store && typeof state.store.setFocus === "function";
  }

  /** The ids on the path from the root to the focus (the focus included); empty without one. */
  function focusPath() {
    if (fx.pathTree !== state.tree || fx.pathFor !== fx.focus) {
      fx.pathTree = state.tree;
      fx.pathFor = fx.focus;
      fx.path = new Set(fx.focus === null ? [] : Model.pathTo(state.tree, fx.focus));
    }
    return fx.path;
  }

  /** Set the focus as far as the map knows (only an idea it has). -> whether it changed. */
  function setFocusId(id) {
    var next = typeof id === "string" && state.byId.has(id) ? id : null;
    if (next === fx.focus) return false;
    fx.focus = next;
    return true;
  }

  /** The focus and project of a list() (either may be missing). -> whether anything shown changed. */
  function takeFocusInfo(result) {
    if (!canFocus()) return false;
    var project = typeof result.project === "string" && result.project !== "" ? result.project : null;
    var pluginDir = typeof result.pluginDir === "string" && Model.installCommand(result.pluginDir) !== null ? result.pluginDir : null;
    var projectChanged = project !== fx.project || pluginDir !== fx.pluginDir;
    fx.project = project;
    fx.pluginDir = pluginDir;
    return setFocusId(result.focus) || projectChanged;
  }

  function applyLinkFocusClasses() {
    var path = focusPath();
    dom.links.selectAll("path.link")
      .classed("on-focus-path", function (l) { return path.has(l.target.data); }); // its source is then on it too
  }

  /** Move the marks to the current focus without redrawing anything. */
  function applyFocusMarks() {
    applyNodeClasses();
    applyLinkFocusClasses();
  }

  function refreshFocusUi() {
    updateFocusChip();
    updateFocusActions();
  }

  // -- the header chip --

  function buildFocusChip(header) {
    if (!canFocus()) return;
    var chip = fxDom.chip = header.append("span").attr("id", "focus-chip").attr("role", "status").attr("hidden", "").node();
    fxDom.chipText = chip.appendChild(h("span", { id: "focus-text" }));
    if (typeof state.store.clearFocus === "function") {
      // no text: the × is drawn by CSS, so the chip's textContent is exactly "Focus: <title>"
      var clear = chip.appendChild(h("button", {
        type: "button", id: "focus-clear", "aria-label": "Clear focus", title: "Clear the focus"
      }));
      clear.addEventListener("click", function () { changeFocus(true); });
    }
  }

  function updateFocusChip() {
    if (!fxDom.chip) return;
    var node = fx.focus === null ? null : state.byId.get(fx.focus);
    var text = node ? "Focus: " + (oneLine(str(node.fields && node.fields.title)) || fx.focus) : "";
    if (fxDom.chipText.textContent !== text) {
      fxDom.chipText.textContent = text;
      fxDom.chip.title = text ? text + " (Claude works on this idea next)" : "";
    }
    if (fxDom.chip.hidden !== !node) fxDom.chip.hidden = !node;
  }

  // -- the editor's actions --

  function buildFocusActions(form) {
    if (!canFocus()) return;
    var row = fxDom.row = form.appendChild(h("div", { id: "focus-actions", class: "focus-actions", role: "group", "aria-label": "Focus" }));
    fxDom.focusBtn = row.appendChild(h("button", { type: "button", id: "btn-focus" }, "Set focus"));
    // its text, aria-label and href are set per idea (updateFocusActions): they name the idea
    fxDom.newTerm = row.appendChild(h("a", {
      id: "btn-newterm", class: "button", rel: "noopener", hidden: "",
      title: "Open Claude Code in a new terminal, in the project, with a first prompt for this idea typed in (not sent)"
    }, "Open in new terminal"));
    fxDom.copyBtn = row.appendChild(h("button", {
      type: "button", id: "btn-copycmd", hidden: "",
      "aria-label": "Copy start command: a shell command that starts Claude Code on this idea",
      title: "Copy a shell command that starts Claude Code in the project on this idea"
    }, "Copy start command"));
    fxDom.copyState = row.appendChild(h("span", { id: "copy-state", class: "copy-state", role: "status" }));
    fxDom.note = row.appendChild(h("p", { id: "install-note", class: "install-note", hidden: "" }));
    fxDom.note.appendChild(h("span", {}, "Needs the ideamap plugin installed in Claude Code (once)."));
    fxDom.installBtn = fxDom.note.appendChild(h("button", {
      type: "button", id: "btn-copyinstall",
      "aria-label": "Copy install command: the shell command that installs the ideamap plugin in Claude Code",
      title: "Copy the command that installs this ideamap plugin in Claude Code (run it once, in a terminal)"
    }, "Copy install command"));
    fxDom.cmd = row.appendChild(h("input", {
      type: "text", id: "start-cmd", readonly: "", hidden: "", spellcheck: "false", autocomplete: "off",
      "aria-label": "Start command (copy it from here)"
    }));
    fxDom.focusBtn.addEventListener("click", function () { changeFocus(false); });
    fxDom.copyBtn.addEventListener("click", function () { copyCommand("start"); });
    fxDom.installBtn.addEventListener("click", function () { copyCommand("install"); });
  }

  /**
   * What starts Claude on `id`: {link, cmd, title (sanitised, maybe ""), install (the install command, or
   * null without a known plugin)}, or null when the actions cannot be offered.
   */
  function startInfo(id) {
    if (fx.project === null || id === null) return null;
    var node = state.byId.get(id);
    var title = Model.sanitizeTitle(node && node.fields ? node.fields.title : "");
    var prompt = Model.starterPrompt(state.store.slug, id, title);
    if (prompt === null) return null;
    var link = Model.launchLink(fx.project, prompt);
    var cmd = Model.startCommand(fx.project, prompt, { pluginDir: fx.pluginDir, name: title });
    if (link === null || cmd === null) return null;
    return { link: link, cmd: cmd, title: title, install: fx.pluginDir === null ? null : Model.installCommand(fx.pluginDir) };
  }

  /** ` "<title>"` (with the space before it), or "" for an idea whose title sanitised to nothing. */
  function quotedTitle(info) {
    return info.title ? " \"" + info.title + "\"" : "";
  }

  function setAttr(el, name, value) {
    if (value === null) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  function updateFocusActions() {
    if (!fxDom.row) return;
    var id = ed.id;
    var isFocus = id !== null && id === fx.focus;
    var label = isFocus ? "Clear focus" : "Set focus";
    if (fxDom.focusBtn.textContent !== label) fxDom.focusBtn.textContent = label;
    setAttr(fxDom.focusBtn, "aria-label", isFocus ? "Clear focus: Claude stops working on this idea"
      : "Set focus: Claude works on this idea next");
    setAttr(fxDom.focusBtn, "title", isFocus ? "Clear the focus" : "Make this idea the focus: Claude works on it next");
    fxDom.focusBtn.disabled = id === null || ed.gone || fx.busy;
    var info = ed.gone ? null : startInfo(id);
    fxDom.newTerm.hidden = !info;
    fxDom.copyBtn.hidden = !info;
    fxDom.note.hidden = !(info && info.install);
    setAttr(fxDom.newTerm, "href", info ? info.link : null);
    var label = info && info.title ? "Open" + quotedTitle(info) + " in a new terminal" : "Open in new terminal";
    if (fxDom.newTerm.textContent !== label) fxDom.newTerm.textContent = label;
    setAttr(fxDom.newTerm, "aria-label", label + ": start Claude Code on this idea");
    var shown = !info ? null : fx.boxFor === "start" ? info.cmd : fx.boxFor === "install" ? info.install : null;
    if (fx.boxFor !== null && fxDom.cmd.value !== shown) hideStartCommand();
  }

  /** Set the focus to the editor's idea, or clear it (`clear`, or that idea already is the focus). */
  async function changeFocus(clear) {
    if (fx.busy || !canFocus()) return;
    var id = ed.id;
    var clearing = clear || (id !== null && id === fx.focus);
    if (!clearing && (id === null || ed.gone)) return;
    fx.busy = true;
    updateFocusActions();
    try {
      // counted as a write: a poll that overlapped it could report the old focus, so it is dropped
      var focus = await runWrite(function () {
        return clearing ? state.store.clearFocus() : state.store.setFocus(id);
      });
      setBanner("focus", null);
      if (setFocusId(clearing ? null : focus)) applyFocusMarks();
    } catch (err) {
      setBanner("focus", "Couldn’t " + (clearing ? "clear" : "set") + " the focus: " + ((err && err.message) || err) + ".", "", [
        { id: "focus-dismiss", label: "OK", title: "Hide this message", onClick: function () { setBanner("focus", null); } }
      ]);
    } finally {
      fx.busy = false;
      refreshFocusUi();
    }
  }

  /**
   * Copy the start command (`kind` "start") or the install command ("install"); where the clipboard
   * refuses, show it selected in the read-only box. The confirmation names the idea.
   */
  async function copyCommand(kind) {
    var id = ed.id;
    var info = ed.gone ? null : startInfo(id);
    var text = !info ? null : kind === "install" ? info.install : info.cmd;
    if (!text) return;
    var copied = false;
    try {
      var clipboard = navigator.clipboard;
      if (clipboard && typeof clipboard.writeText === "function") {
        await clipboard.writeText(text);
        copied = true;
      }
    } catch (e) {
      copied = false; // not allowed here (no permission, not focused): the box below instead
    }
    if (ed.id !== id) return; // the user moved on meanwhile
    var install = kind === "install";
    if (copied) {
      hideStartCommand();
      showCopyState(install ? "Install command copied" : info.title ? "Copied for" + quotedTitle(info) : "Copied", COPIED_MS);
    } else {
      fx.boxFor = install ? "install" : "start";
      fxDom.cmd.value = text;
      fxDom.cmd.setAttribute("aria-label", install ? "Install command (copy it from here)"
        : "Start command" + quotedTitle(info) + " (copy it from here)");
      fxDom.cmd.hidden = false;
      fxDom.cmd.focus();
      fxDom.cmd.select();
      showCopyState(install ? "Copy the install command from the box below"
        : "Copy the command" + (info.title ? " for" + quotedTitle(info) : "") + " from the box below", 0);
    }
  }

  function showCopyState(text, ms) {
    clearTimeout(fx.copyTimer);
    fx.copyTimer = null;
    fxDom.copyState.textContent = text;
    if (ms) fx.copyTimer = setTimeout(function () { fxDom.copyState.textContent = ""; }, ms);
  }

  function hideStartCommand() {
    if (!fxDom.cmd) return;
    fx.boxFor = null;
    fxDom.cmd.hidden = true;
    fxDom.cmd.value = "";
    showCopyState("", 0);
  }

  /* ===== review aids ===== */
  /*
   * For a reviewer of many ideas Claude wrote: which ideas are new or changed since they last looked,
   * and which questions still have no decision, without opening each file (Model.reviewQueue).
   *  - An idea's optional `reviewed` (local YYYY-MM-DDTHH:MM:SS) is set by the user's own saves and by
   *    "Mark reviewed" (#btn-reviewed); Claude never sets it. The root's `reviewed` is the baseline
   *    that "Mark all reviewed" sets: what existed and was unchanged then counts as reviewed. A map
   *    whose root has no `reviewed` (every older map) flags no idea that lacks its own.
   *  - File times (mtime) only count in server mode; a shared file has only the dates in its data.
   *  - The map marks an idea to review (data-review="true", a small dot); the header's "Review (n)"
   *    (#review-count) opens #review-queue, listing the pending decisions and the ideas to review;
   *    a click selects the idea (through the editor, which saves first).
   *  - All of it is recomputed on each redraw (polls redraw only when something changed): no timers,
   *    and the list is only rebuilt when what it shows changed, keeping the keyboard focus on it.
   */

  var rv = {
    open: false,      // #review-queue is shown
    busy: false,      // "Mark all reviewed" is running
    listKey: null     // what the list shows, to rebuild it only when that changes
  };
  var rvDom = {};

  function computeReview() {
    state.review = Model.reviewQueue(state.nodes, state.tree, { useMtime: state.store.mode === "server" });
    state.reviewSet = new Set(state.review.changed);
  }

  function buildReviewButton(header) {
    rvDom.count = header.append("button").attr("type", "button").attr("id", "review-count")
      .attr("aria-expanded", "false").attr("aria-controls", "review-queue")
      .attr("title", "Ideas to review and decisions still pending")
      .text("Review (0)").on("click", function () { toggleReviewQueue(!rv.open, true); })
      .on("keydown", function (event) {
        if (event.key === "Escape" && rv.open) toggleReviewQueue(false, true);
      }).node();
  }

  function buildReviewQueue(wrap) {
    var panel = rvDom.panel = wrap.append("div").attr("id", "review-queue").attr("role", "region")
      .attr("aria-label", "Review queue").attr("tabindex", "-1").attr("hidden", "").node();
    var head = panel.appendChild(h("div", { class: "review-head" }));
    head.appendChild(h("span", { class: "review-title" }, "To review"));
    rvDom.all = head.appendChild(h("button", {
      type: "button", id: "btn-review-all",
      title: "Count everything as reviewed now (sets the root idea's reviewed time); pending decisions stay listed"
    }, "Mark all reviewed"));
    rvDom.list = panel.appendChild(h("ul", { id: "review-list" }));
    rvDom.empty = panel.appendChild(h("p", { class: "review-empty", hidden: "" }, "Nothing to review"));
    rvDom.all.addEventListener("click", markAllReviewed);
    panel.addEventListener("keydown", function (event) {
      if (event.key === "Escape") toggleReviewQueue(false, true);
    });
  }

  /**
   * Show or hide the queue. With `moveFocus` (the user opened or closed it): opening puts the keyboard
   * focus on its first entry (or on the panel when it is empty), closing puts it back on "Review (n)".
   * Only the queue and that button take the focus, so an editor field it leaves is blurred (and saved)
   * as by any click, before anything else happens.
   */
  function toggleReviewQueue(open, moveFocus) {
    rv.open = open;
    if (open && lg.help) toggleHelp(false, false); // the two share the map's top right corner
    rvDom.panel.hidden = !open;
    rvDom.count.setAttribute("aria-expanded", open ? "true" : "false");
    rv.listKey = null; // rebuilt when shown
    updateReviewUi();
    if (!moveFocus) return;
    if (open) (rvDom.list.querySelector("button") || rvDom.panel).focus();
    else rvDom.count.focus();
  }

  /** The queue's entries: pending decisions, then ideas to review, each in map order. */
  function reviewEntries() {
    var entries = [];
    state.review.pending.forEach(function (id) { entries.push({ id: id, reason: "pending" }); });
    state.review.changed.forEach(function (id) { entries.push({ id: id, reason: "changed" }); });
    return entries;
  }

  var REVIEW_REASONS = { pending: "Decision pending", changed: "New or changed since reviewed" };

  function entryTitle(id) {
    var node = state.byId.get(id);
    return oneLine(str(node && node.fields && node.fields.title)) || id;
  }

  /** The header count, the queue (only rebuilt when it changed) and the editor's review controls. */
  function updateReviewUi() {
    if (!rvDom.count) return;
    var entries = reviewEntries();
    var label = "Review (" + entries.length + ")";
    if (rvDom.count.textContent !== label) rvDom.count.textContent = label;
    rvDom.count.setAttribute("data-count", String(entries.length));
    rvDom.all.disabled = rv.busy || !state.byId.has(ROOT_ID);
    updateReviewControls();
    if (!rv.open) return;
    var shown = entries.map(function (e) { return [e.id, e.reason, entryTitle(e.id)]; });
    var key = JSON.stringify(shown);
    if (key === rv.listKey) return;
    rv.listKey = key;
    var active = document.activeElement;
    var focused = active && rvDom.list.contains(active) ? active.getAttribute("data-key") : null;
    rvDom.list.textContent = "";
    var refocus = null;
    shown.forEach(function (item) {
      var li = rvDom.list.appendChild(h("li"));
      var button = li.appendChild(h("button", {
        type: "button", class: "review-item", "data-id": item[0], "data-reason": item[1], "data-key": item[1] + ":" + item[0]
      }));
      button.appendChild(h("span", { class: "review-item-title" }, item[2]));
      button.appendChild(h("span", { class: "review-item-reason" }, REVIEW_REASONS[item[1]]));
      button.addEventListener("click", function () { reviewSelect(item[0]); });
      if (focused === item[1] + ":" + item[0]) refocus = button;
    });
    rvDom.empty.hidden = shown.length > 0;
    if (refocus) refocus.focus();
    else if (focused !== null) rvDom.panel.focus();
  }

  /** Select a queued idea, unfolding the ideas above it so the map shows it. */
  function reviewSelect(id) {
    if (!state.byId.has(id)) return;
    var parent = treeParent(id);
    if (parent !== null) {
      unfoldPath(parent);
      render();
    }
    select(id);
  }

  /** The editor's "Mark reviewed" button and the line saying when the shown idea was reviewed. */
  function updateReviewControls() {
    if (!edDom.reviewBtn) return;
    var id = ed.id;
    var isRoot = id === ROOT_ID;
    var label = isRoot ? "Mark all reviewed" : "Mark reviewed";
    if (edDom.reviewBtn.textContent !== label) edDom.reviewBtn.textContent = label;
    setAttr(edDom.reviewBtn, "title", isRoot
      ? "Count everything as reviewed now (sets this root idea's reviewed time)"
      : "Record that you have reviewed this idea now");
    edDom.reviewBtn.disabled = id === null || ed.gone || !!ed.conflict || rv.busy;
    var stamp = str(ed.base && ed.base.fields && ed.base.fields.reviewed);
    var text = "";
    if (id !== null) {
      text = isFinite(Model.reviewStampMs(stamp)) ? "Reviewed " + stamp.replace("T", " ").slice(0, 16) : "Not reviewed yet";
      if (state.reviewSet.has(id)) text += " · changed since";
    }
    if (edDom.reviewedState.textContent !== text) edDom.reviewedState.textContent = text;
  }

  /** "Mark reviewed": save the shown idea with `reviewed` = now (its unsaved text with it). -> whether it worked. */
  function markReviewed() {
    var id = ed.id;
    if (id === null || ed.gone || ed.conflict) return Promise.resolve(false);
    return save(true, id);
  }

  /**
   * "Mark all reviewed": the root's `reviewed` becomes now. With the root in the editor this is its
   * "Mark reviewed" (the editor's save, so its text and base stay in step); otherwise only that one
   * field of root.md is sent (the editor and its text are not involved). A root changed on disk since
   * the last poll is retried once against its current version: only `reviewed` changes.
   */
  async function markAllReviewed() {
    if (rv.busy || !state.byId.has(ROOT_ID)) return;
    rv.busy = true;
    updateReviewUi();
    try {
      if (ed.id === ROOT_ID) {
        if (!(await markReviewed()) && ed.id === ROOT_ID) refused();
        return;
      }
      var fields = {};
      putField(fields, "reviewed", Model.nowIso());
      var mtime = state.byId.get(ROOT_ID).mtime;
      for (var attempt = 0; ; attempt++) {
        try {
          var node = await runWrite(function () { return state.store.update(ROOT_ID, { fields: fields }, mtime); });
          if (!node || typeof node !== "object" || node.id !== ROOT_ID) throw new Error("unexpected answer from the store");
          putNode(node);
          if (ed.id === ROOT_ID) editorSync(); // the editor moved to the root meanwhile: follow (or flag) the new version
          setBanner("review", null);
          return;
        } catch (err) {
          if (attempt === 0 && err && err.conflict && err.current && typeof err.current.mtime === "number") {
            mtime = err.current.mtime;
            continue;
          }
          setBanner("review", "Couldn’t mark everything reviewed: " + ((err && err.message) || err) + ".", "", [
            { id: "review-dismiss", label: "OK", title: "Hide this message", onClick: function () { setBanner("review", null); } }
          ]);
          return;
        }
      }
    } finally {
      rv.busy = false;
      updateReviewUi();
    }
  }

  /* ===== colour, legend, help and NEW ===== */
  /*
   * What the colours and marks mean, in the app itself (Model.STAGES, Model.CONFIDENCES, Model.MARKS and
   * Model.HELP are the one source of the words):
   *  - #map[data-color-by] is "stage" (default) or "confidence" (state.colorBy, kept in localStorage under
   *    "ideamap:colorBy"); every card has data-stage and data-confidence and the CSS does the rest, so a
   *    switch redraws nothing.
   *  - The legend (bottom left of the map; open or closed is remembered, open the first time unless the map
   *    is narrow) has the switch, one row per stage or confidence with its count, the marks and "Mark all
   *    seen". A row click highlights its ideas and dims the rest (again, or Escape, clears; not saved).
   *    Polls only change the counts' text: the legend is never rebuilt by a poll.
   *  - The "?" header button opens the help panel; Escape closes it and puts the focus back on "?".
   *  - NEW: localStorage["ideamap:seen:<slug>"] lists the ids already seen (Model.SEEN_CAP at most). The
   *    first visit to a brainstorm records every idea as seen, so nothing is badged; later ideas are badged
   *    until selected (or "Mark all seen"). Without storage there are no badges. The exported page uses the
   *    same key with the slug of its data block.
   * Every storage access goes through storageGet/storageSet (never throws); the page works without it.
   */

  var COLOR_BY_KEY = "ideamap:colorBy";
  var LEGEND_KEY = "ideamap:legend";
  var SEEN_PREFIX = "ideamap:seen:";
  var LEGEND_NARROW = 640;          // a map narrower than this (px) starts with the legend closed
  var lg = {
    open: true,
    highlight: null,                // the stage or confidence id highlighted, or null
    entries: new Map(),             // id -> {button, count} of the rows shown
    help: false                     // the help panel is shown
  };
  var lgDom = {};
  var nw = { key: null, seen: [], enabled: false };

  function loadColorBy() {
    return storageGet(COLOR_BY_KEY) === "confidence" ? "confidence" : "stage";
  }

  /** The value the current colouring shows for idea `id`: its stage, or its confidence (null for the topic). */
  function colourValue(id) {
    var stage = state.stages.get(id) || "not-started";
    if (state.colorBy !== "confidence") return stage;
    return stage === "topic" ? null : Model.confidenceOf(state.byId.get(id));
  }

  function colourTable() {
    return state.colorBy === "confidence" ? Model.CONFIDENCES : Model.STAGES;
  }

  function computeStages() {
    var stages = new Map();
    state.byId.forEach(function (node, id) { stages.set(id, Model.stageOf(node, state.tree, state.nodes)); });
    state.stages = stages;
  }

  // -- the legend --

  function buildLegend(wrap) {
    var stored = storageGet(LEGEND_KEY);
    var narrow = wrap.node().clientWidth > 0 && wrap.node().clientWidth < LEGEND_NARROW;
    lg.open = stored === "open" || (stored !== "closed" && !narrow);
    var box = lgDom.box = wrap.append("section").attr("id", "legend").attr("aria-label", "Legend")
      .attr("data-color-by", state.colorBy).node();
    lgDom.toggle = box.appendChild(h("button", {
      type: "button", id: "legend-toggle", "aria-controls": "legend-body", title: "Show or hide the legend"
    }, "Legend"));
    var body = lgDom.body = box.appendChild(h("div", { id: "legend-body" }));

    var group = body.appendChild(h("div", { class: "legend-colorby", role: "radiogroup", "aria-labelledby": "legend-colorby-label" }));
    group.appendChild(h("span", { id: "legend-colorby-label", class: "legend-label" }, "Colour by"));
    lgDom.radios = [["stage", "Stage"], ["confidence", "Confidence"]].map(function (item) {
      var label = group.appendChild(h("label", { class: "legend-radio" }));
      var input = label.appendChild(h("input", { type: "radio", name: "ideamap-color-by", value: item[0], id: "color-by-" + item[0] }));
      label.appendChild(h("span", {}, item[1]));
      input.checked = item[0] === state.colorBy;
      input.addEventListener("change", function () { if (input.checked) setColorBy(item[0]); });
      return input;
    });
    body.appendChild(h("p", { class: "legend-hint" }, "Click a row to highlight those ideas."));
    lgDom.list = body.appendChild(h("ul", { id: "legend-entries" }));

    var marks = body.appendChild(h("details", { class: "legend-marks" }));
    marks.appendChild(h("summary", {}, "What the marks mean"));
    var markList = marks.appendChild(h("ul", { id: "legend-marks" }));
    Model.MARKS.forEach(function (m) {
      var li = markList.appendChild(h("li", { "data-mark": m.id }));
      li.appendChild(markIcon(m.id));
      var text = li.appendChild(h("span", { class: "legend-mark-text" }));
      text.appendChild(h("span", { class: "legend-mark-symbol" }, m.symbol));
      text.appendChild(h("span", { class: "legend-meaning" }, m.meaning));
    });
    lgDom.seenAll = body.appendChild(h("button", {
      type: "button", id: "btn-seen-all", hidden: "", title: "Clear every NEW badge (remembered in this browser)"
    }, "Mark all seen"));

    lgDom.toggle.addEventListener("click", function () { setLegendOpen(!lg.open, true); });
    lgDom.seenAll.addEventListener("click", markAllSeen);
    box.addEventListener("keydown", function (event) {
      if (event.key !== "Escape") return;
      if (lg.highlight !== null) {
        setHighlight(null); // the focus stays on the row
        event.preventDefault();
      } else if (lg.open) {
        setLegendOpen(false, true);
        lgDom.toggle.focus();
      }
    });
    setLegendOpen(lg.open, false);
    buildLegendEntries();
    document.addEventListener("keydown", onHighlightEscape, true); // capture: it sees the panels before they close
  }

  /**
   * Escape anywhere clears the legend's highlight, unless something else uses this Escape. In order: the legend
   * itself (its own handler), an open help panel or review queue (they close first), the delete confirmation,
   * and a field or control of the editor. Only an Escape that cleared the highlight is consumed.
   */
  function onHighlightEscape(event) {
    if (event.key !== "Escape" || event.defaultPrevented || lg.highlight === null) return;
    var target = event.target;
    if (target && target.nodeType === 1 && lgDom.box.contains(target)) return;
    if (lg.help || rv.open || edDom.confirm) return;
    if (typingInto(target) || (target && target.nodeType === 1 && dom.editor.node().contains(target))) return;
    setHighlight(null);
    event.preventDefault();
  }

  function setLegendOpen(open, remember) {
    lg.open = open;
    lgDom.body.hidden = !open;
    lgDom.box.setAttribute("data-open", open ? "true" : "false");
    lgDom.toggle.setAttribute("aria-expanded", open ? "true" : "false");
    if (remember) storageSet(LEGEND_KEY, open ? "open" : "closed");
  }

  /** The rows of the current colouring (only when it changes: polls just update the counts). */
  function buildLegendEntries() {
    lgDom.list.textContent = "";
    lg.entries = new Map();
    var attr = state.colorBy === "confidence" ? "data-confidence" : "data-stage";
    colourTable().forEach(function (entry) {
      var li = lgDom.list.appendChild(h("li"));
      var button = li.appendChild(h("button", {
        type: "button", class: "legend-entry", "data-value": entry.id, "aria-pressed": "false", title: entry.meaning
      }));
      var swatch = button.appendChild(h("span", { class: "legend-swatch", "aria-hidden": "true" }, settledStage(entry.id) ? "✓" : ""));
      swatch.setAttribute(attr, entry.id);
      if (state.colorBy === "confidence" && hasOwn.call(LEVELS, entry.id)) swatch.appendChild(miniIcon("confidence-level", LEVELS[entry.id]));
      if (state.colorBy === "stage" && entry.id === "in-progress") swatch.appendChild(miniIcon("in-progress"));
      var text = button.appendChild(h("span", { class: "legend-text" }));
      var head = text.appendChild(h("span", { class: "legend-row" }));
      head.appendChild(h("span", { class: "legend-name" }, entry.label));
      var count = head.appendChild(h("span", { class: "legend-count" }, "")); // set (with the label) just below
      text.appendChild(h("span", { class: "legend-meaning", id: "legend-meaning-" + entry.id }, entry.meaning));
      button.setAttribute("aria-describedby", "legend-meaning-" + entry.id); // the label is short: the meaning is read too
      button.addEventListener("click", function () { setHighlight(lg.highlight === entry.id ? null : entry.id); });
      lg.entries.set(entry.id, { button: button, count: count, label: entry.label });
    });
    updateLegendCounts();
  }

  /** The counts (and the NEW count): text changes only, nothing is rebuilt and the focus stays where it is. */
  function updateLegendCounts() {
    if (!lgDom.list) return;
    var counts = new Map();
    state.byId.forEach(function (node, id) {
      var value = colourValue(id);
      if (value !== null) counts.set(value, (counts.get(value) || 0) + 1);
    });
    lg.entries.forEach(function (entry, id) {
      var n = String(counts.get(id) || 0);
      if (entry.count.textContent !== n) {
        entry.count.textContent = n;
        entry.button.setAttribute("aria-label", entry.label + ": " + n + (n === "1" ? " idea" : " ideas"));
      }
      entry.button.setAttribute("data-count", n);
    });
    var unseen = state.unseen.size;
    var label = "Mark all seen (" + unseen + " NEW)";
    if (lgDom.seenAll.textContent !== label) lgDom.seenAll.textContent = label;
    lgDom.seenAll.hidden = !nw.enabled;
    lgDom.seenAll.disabled = unseen === 0;
  }

  function setColorBy(value) {
    if (value !== "stage" && value !== "confidence") return;
    storageSet(COLOR_BY_KEY, value);
    if (value === state.colorBy) return;
    state.colorBy = value;
    lg.highlight = null;
    dom.svg.attr("data-color-by", value);
    lgDom.box.setAttribute("data-color-by", value);
    lgDom.radios.forEach(function (r) { r.checked = r.value === value; });
    buildLegendEntries();
    applyHighlight();
  }

  /** Highlight the ideas whose stage or confidence is `value` (null: none); never saved. */
  function setHighlight(value) {
    lg.highlight = value;
    applyHighlight();
  }

  function isDimmed(id) {
    return lg.highlight !== null && colourValue(id) !== lg.highlight;
  }

  /** The dimming, the rows' pressed state and the map's data-highlight; classes only, no redraw. */
  function applyHighlight() {
    if (lg.highlight !== null && !lg.entries.has(lg.highlight)) lg.highlight = null;
    dom.svg.attr("data-highlight", lg.highlight);
    lg.entries.forEach(function (entry, id) { entry.button.setAttribute("aria-pressed", id === lg.highlight ? "true" : "false"); });
    dom.nodes.selectAll("g.node").classed("dim", function (d) { return isDimmed(d.data); });
    dom.links.selectAll("path.link").classed("dim", function (l) { return isDimmed(l.target.data) || isDimmed(l.source.data); });
  }

  // Tiny pictures of the marks for the legend: [tag, attributes, text?], drawn with createElementNS.
  var CARD_ICON = ["rect", { class: "ic-card", x: 4, y: 4, width: 26, height: 14, rx: 3 }];
  var MARK_ICONS = {
    selected: [["rect", { class: "ic-halo", x: 2, y: 2, width: 30, height: 18, rx: 5 }], CARD_ICON,
      ["rect", { class: "ic-selected", x: 4, y: 4, width: 26, height: 14, rx: 3 }]],
    focus: [CARD_ICON, ["rect", { class: "ic-focus", x: 1.5, y: 1.5, width: 31, height: 19, rx: 5 }]],
    "on-path": [["line", { class: "ic-path-link", x1: 0, y1: 11, x2: 4, y2: 11 }], CARD_ICON,
      ["rect", { class: "ic-onpath", x: 1.5, y: 1.5, width: 31, height: 19, rx: 5 }]],
    "new": [["rect", { class: "ic-new", x: 2, y: 4, width: 30, height: 13, rx: 6.5 }],
      ["text", { class: "ic-new-text", x: 17, y: 10.5, dy: "0.35em", "text-anchor": "middle" }, "NEW"]],
    review: [CARD_ICON, ["circle", { class: "ic-review", cx: 9, cy: 4, r: 3.5 }]],
    incomplete: [CARD_ICON, ["circle", { class: "ic-incomplete", cx: 25, cy: 4, r: 4 }]],
    changed: [["rect", { class: "ic-changed", x: 2, y: 2, width: 30, height: 18, rx: 5 }], CARD_ICON],
    chosen: [["text", { class: "ic-glyph", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "✓"]],
    rejected: [["text", { class: "ic-rejected", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "Abc"],
      ["line", { class: "ic-strike", x1: 6, y1: 11, x2: 28, y2: 11 }]],
    parked: [["rect", { class: "ic-card ic-parked", x: 4, y: 4, width: 26, height: 14, rx: 3 }]],
    question: [["text", { class: "ic-qmark", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "?"]],
    orphan: [["text", { class: "ic-warn", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "⚠"]],
    fold: [["circle", { class: "ic-fold", cx: 17, cy: 11, r: 7 }],
      ["text", { class: "ic-fold-text", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "−"]],
    notes: [["text", { class: "ic-notes", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "notes: 2"]],
    "in-progress": [["rect", { class: "ic-card ic-progress-card", x: 4, y: 4, width: 26, height: 14, rx: 3 }]],
    "confidence-level": []
  };

  var SVG_NS = "http://www.w3.org/2000/svg";

  function svgPart(parent, tag, attrs) {
    var el = parent.appendChild(document.createElementNS(SVG_NS, tag));
    Object.keys(attrs).forEach(function (key) { el.setAttribute(key, attrs[key]); });
    return el;
  }

  /** The bars or the half circle alone (centred in a 20 x 12 box), for a legend swatch or mark icon. */
  function miniIcon(kind, level) {
    var svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "mini-icon");
    svg.setAttribute("viewBox", "-11 -6 22 12");
    svg.setAttribute("width", "20");
    svg.setAttribute("height", "12");
    svg.setAttribute("aria-hidden", "true");
    if (kind === "in-progress") {
      svgPart(svg, "circle", { class: "progress-ring", r: 4.5 });
      svgPart(svg, "path", { class: "progress-half", d: "M0,-4.5 A4.5,4.5 0 0 0 0,4.5 Z" });
    } else {
      barSpecs(level).forEach(function (b) {
        svgPart(svg, "rect", { class: b.filled ? "bar bar-on" : "bar bar-off", x: b.x, y: b.y, width: b.w, height: b.h });
      });
    }
    return svg;
  }

  function markIcon(id) {
    var ns = SVG_NS;
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "legend-icon");
    svg.setAttribute("viewBox", "0 0 34 22");
    svg.setAttribute("width", "34");
    svg.setAttribute("height", "22");
    svg.setAttribute("aria-hidden", "true");
    (hasOwn.call(MARK_ICONS, id) ? MARK_ICONS[id] : []).forEach(function (part) {
      var el = svgPart(svg, part[0], part[1]);
      if (part[2] !== undefined) el.textContent = part[2];
    });
    if (id === "in-progress" || id === "confidence-level") { // the same drawing as on the cards
      var g = svgPart(svg, "g", { transform: "translate(" + (id === "in-progress" ? 25 : 17) + "," + (id === "in-progress" ? 18 : 11) + ")" });
      if (id === "in-progress") {
        svgPart(g, "circle", { class: "progress-ring", r: 4.5 });
        svgPart(g, "path", { class: "progress-half", d: "M0,-4.5 A4.5,4.5 0 0 0 0,4.5 Z" });
      } else {
        svgPart(g, "rect", { class: "edge-pill", x: -13, y: -5, width: 26, height: 10, rx: 5 });
        barSpecs(2).forEach(function (b) {
          svgPart(g, "rect", { class: b.filled ? "bar bar-on" : "bar bar-off", x: b.x, y: b.y, width: b.w, height: b.h });
        });
      }
    }
    return svg;
  }

  // -- the help panel --

  function buildHelpButton(header) {
    lgDom.helpBtn = header.append("button").attr("type", "button").attr("id", "btn-help")
      .attr("aria-expanded", "false").attr("aria-controls", "help-panel")
      .attr("title", "Help: what the words, colours and marks mean").attr("aria-label", "Help")
      .text("?").on("click", function () { toggleHelp(!lg.help, true); })
      .on("keydown", function (event) {
        if (event.key === "Escape" && lg.help) toggleHelp(false, true);
      }).node();
  }

  function buildHelpPanel(wrap) {
    var panel = lgDom.help = wrap.append("div").attr("id", "help-panel").attr("role", "region")
      .attr("aria-label", "Help").attr("tabindex", "-1").attr("hidden", "").node();
    var head = panel.appendChild(h("div", { class: "help-head" }));
    head.appendChild(h("span", { class: "help-title" }, "What things mean"));
    var close = head.appendChild(h("button", { type: "button", id: "help-close", "aria-label": "Close help", title: "Close (Esc)" }));
    var list = panel.appendChild(h("dl", { id: "help-list" }));
    Model.HELP.forEach(function (entry) {
      list.appendChild(h("dt", {}, entry.title));
      var dd = list.appendChild(h("dd", {}, entry.text));
      var table = entry.title === "Stage" ? Model.STAGES : entry.title === "Confidence" ? Model.CONFIDENCES : null;
      if (!table) return;
      var ul = dd.appendChild(h("ul"));
      table.forEach(function (row) {
        var li = ul.appendChild(h("li"));
        li.appendChild(h("strong", {}, row.label + ": "));
        li.appendChild(document.createTextNode(row.meaning));
      });
    });
    panel.appendChild(h("p", { class: "help-foot" }, "The legend at the bottom left of the map explains every colour and mark."));
    close.addEventListener("click", function () { toggleHelp(false, true); });
    panel.addEventListener("keydown", function (event) {
      if (event.key === "Escape") toggleHelp(false, true);
    });
  }

  /** Show or hide the help panel; with `moveFocus`, opening focuses it and closing puts the focus back on "?". */
  function toggleHelp(open, moveFocus) {
    lg.help = open;
    lgDom.help.hidden = !open;
    lgDom.helpBtn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open && rv.open) toggleReviewQueue(false, false); // the two share the map's top right corner
    if (!moveFocus) return;
    if (open) lgDom.help.focus();
    else lgDom.helpBtn.focus();
  }

  // -- NEW --

  /**
   * After each list: the ideas to badge (state.unseen). The first visit to this brainstorm (no usable seen
   * list) records every idea as seen; storage that cannot be written turns the badges off.
   */
  function syncSeen() {
    var slug = state.store.slug;
    if (typeof slug !== "string" || slug === "") return;
    var ids = Array.from(state.byId.keys());
    var key = SEEN_PREFIX + slug;
    if (nw.key !== key) {
      nw.key = key;
      var stored = Model.parseSeen(storageGet(key));
      if (stored === null) {
        nw.seen = Model.rememberSeen([], ids, ids);
        nw.enabled = storageSet(key, JSON.stringify(nw.seen));
      } else {
        nw.seen = stored;
        nw.enabled = true;
      }
    }
    state.unseen = nw.enabled ? new Set(Model.unseenIds(ids, nw.seen, false)) : new Set();
  }

  /** Record `ids` as seen and take their badges off the map (only those cards change). */
  function markSeen(ids) {
    if (!nw.enabled || nw.key === null) return;
    var known = new Set(nw.seen);
    var add = ids.filter(function (id) { return typeof id === "string" && !known.has(id); });
    if (!add.length) return;
    var live = Array.from(state.byId.keys()).concat(add);
    // another tab may have added ids since this page read the list: merge, never overwrite them
    var stored = Model.parseSeen(storageGet(nw.key));
    nw.seen = Model.rememberSeen(stored ? Model.mergeSeen(stored, nw.seen, live) : nw.seen, add, live);
    storageSet(nw.key, JSON.stringify(nw.seen)); // full storage: still cleared for this page
    var gone = new Set(add.filter(function (id) { return state.unseen.delete(id); }));
    if (!gone.size) return;
    // only those cards: badge, tooltip and aria-label lose their NEW
    dom.nodes.selectAll("g.node").filter(function (d) { return gone.has(d.data); }).each(drawNode);
    updateLegendCounts();
  }

  function markAllSeen() {
    var hadFocus = document.activeElement === lgDom.seenAll;
    markSeen(Array.from(state.byId.keys()));
    if (hadFocus && lgDom.seenAll.disabled) lgDom.toggle.focus(); // a disabled button would drop the focus
  }

  /** Another tab of this page changed the seen list: follow it (only the cards whose badge changes). */
  function onSeenStorage(event) {
    if (!nw.enabled || event.key !== nw.key) return;
    var stored = Model.parseSeen(event.newValue);
    if (stored === null) return;
    nw.seen = stored;
    var before = state.unseen;
    syncSeen();
    var changed = new Set();
    before.forEach(function (id) { if (!state.unseen.has(id)) changed.add(id); });
    state.unseen.forEach(function (id) { if (!before.has(id)) changed.add(id); });
    if (!changed.size) return;
    dom.nodes.selectAll("g.node").filter(function (d) { return changed.has(d.data); }).each(drawNode);
    updateLegendCounts();
  }

  /* ===== standalone mode (a shared file opened from disk) ===== */
  /*
   * The ideas live in a memory store, so nothing is written anywhere until the user saves:
   *  - #dirty says whether there is anything unsaved; closing the tab with it warns (beforeunload).
   *  - Every change (and the editor's not yet applied text) is backed up to localStorage, 500 ms
   *    after the last one and at once when the page is hidden or closed, under
   *    "ideamap:<slug>:<djb2 of the data block as loaded>". Reopening the same file offers it back.
   *    While an offer is unanswered, this page's edits go to a sibling "<key>:<id>" instead, so
   *    neither copy is lost; the banner offers each kept copy in turn, newest first (see
   *    createBackupBook in store.js for the rules).
   *    Storage may be blocked or full: every access is wrapped, and the app works without it.
   *  - Save writes a copy of the page as it was loaded with the current ideas in its data block:
   *    in place through the File System Access API where there is one, else as a download.
   */

  var BACKUP_MS = 500;

  function storage() {
    try {
      return window.localStorage || null; // the getter itself throws where storage is blocked
    } catch (e) {
      return null;
    }
  }

  function storageGet(key) {
    try {
      var s = storage();
      return s ? s.getItem(key) : null;
    } catch (e) {
      return null;
    }
  }

  /** -> whether the value was stored (false when storage is blocked or full). */
  function storageSet(key, value) {
    try {
      var s = storage();
      if (!s) return false;
      s.setItem(key, value);
      return true;
    } catch (e) {
      return false;
    }
  }

  function storageRemove(key) {
    try {
      var s = storage();
      if (s) s.removeItem(key);
    } catch (e) { /* nothing to do: the app works without storage */ }
  }

  function storageKeys() {
    var keys = [];
    try {
      var s = storage();
      for (var i = 0; s && i < s.length; i++) keys.push(s.key(i));
    } catch (e) { /* blocked: no keys */ }
    return keys;
  }

  var storageAdapter = { get: storageGet, set: storageSet, remove: storageRemove, keys: storageKeys };

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  /**
   * What the page's data block holds: null (server mode), or {text, slug, nodes, error}. Found
   * through the DOM, never by searching the page's text (the scripts mention the tag in comments).
   */
  function readEmbedded() {
    var el = document.getElementById("ideamap-data");
    var text = el ? el.textContent : "null";
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return { text: text, slug: "", nodes: [], error: "its data is not valid JSON" };
    }
    if (data === null) return null;
    var slug = isObject(data) && typeof data.slug === "string" && /^[a-z0-9-]+$/.test(data.slug) ? data.slug : "";
    try {
      if (!isObject(data) || data.format !== 1) throw new Error("unsupported data format");
      if (!slug) throw new Error("invalid slug");
      return { text: text, slug: slug, nodes: window.IdeamapStore.normalizeNodes(data.nodes), error: "" };
    } catch (e) {
      return { text: text, slug: slug, nodes: [], error: (e && e.message) || String(e) };
    }
  }

  /** The page as loaded, before the app built #app or changed the title: what Save starts from. */
  function pristineCopy() {
    try {
      var doc = document.implementation.createHTMLDocument("");
      doc.replaceChild(doc.importNode(document.documentElement, true), doc.documentElement);
      return doc;
    } catch (e) {
      return null;
    }
  }

  function startStandalone(embedded) {
    sa.blockText = embedded.text;
    sa.embedded = embedded.nodes;
    sa.canSave = !embedded.error && sa.pristine !== null;
    if (!sa.canSave) dom.save.attr("disabled", "");
    updateDirty();
    state.store.onChange(function () {
      updateDirty();
      scheduleBackup();
    });
    edDom.form.addEventListener("input", scheduleBackup); // text not applied yet is backed up too
    window.addEventListener("pagehide", flushBackup);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "hidden") flushBackup();
    });
    state.store.list().then(function (result) {
      applyList(result);
      if (embedded.error) {
        setBanner("error", "This file’s ideas can’t be read (" + embedded.error + "), so there is nothing to show or save.");
        return;
      }
      if (sa.pristine === null) {
        setBanner("error", "This browser can’t make a copy of the page, so Save is not available.");
      }
      if (!sa.canSave) return;
      sa.book = window.IdeamapStore.createBackupBook({
        storage: storageAdapter,
        base: window.IdeamapStore.backupKey(state.store.slug, sa.blockText),
        slug: state.store.slug,
        embedded: sa.embedded,
        current: function () { return unsavedAnywhere() ? backupNodes() : null; }
      });
      sa.book.load().ignored.forEach(function (bad) { // unusable copies are left alone, never fatal
        if (window.console) console.warn("ideamap: ignoring an unusable backup " + bad.key + " (" + bad.reason + ")");
      });
      showOffer();
    }, function (e) {
      setBanner("error", listErrorText(e));
    });
  }

  /** Anything not in the file yet: changes in the store, or text in the editor not applied yet. */
  function unsavedAnywhere() {
    return state.store.isDirty() || !!ed.inflight || isDirty();
  }

  function updateDirty() {
    if (!dom.dirty) return;
    var dirty = unsavedAnywhere();
    if (dom.dirty.attr("data-dirty") !== (dirty ? "true" : "false")) scheduleBackup(); // e.g. edits discarded
    dom.dirty.attr("data-dirty", dirty ? "true" : "false")
      .text(dirty ? "Unsaved changes" : "Saved")
      .attr("title", dirty ? "Changes not saved to the file yet: use Save" : "Everything is in the file");
  }

  // -- backup --

  /** The banner for the newest kept copy still unanswered (the others come next), or none. */
  function showOffer() {
    var offers = sa.book ? sa.book.offers() : [];
    if (!offers.length) {
      setBanner("backup", null);
      return;
    }
    var first = offers[0];
    var more = offers.length - 1;
    var when = first.saved === null ? "an earlier visit" : new Date(first.saved).toLocaleString();
    setBanner("backup", "This browser kept changes to this file from " + when + "." +
      (more ? " (" + more + " older kept " + (more === 1 ? "copy" : "copies") + " after this one.)" : ""),
      "They may already be in a copy you saved. Restore puts them back here; Discard deletes this kept copy." +
      (more ? " Then the next one is offered." : ""), [
        { id: "backup-restore", label: "Restore", title: "Show these kept changes (then Save to keep them)",
          onClick: function () { restoreBackup(first.key); } },
        { id: "backup-discard", label: "Discard", title: "Delete this kept copy",
          onClick: function () { discardBackup(first.key); } }
      ]);
  }

  function isOffered(key) {
    return !!sa.book && sa.book.offers().some(function (o) { return o.key === key; });
  }

  /**
   * Show a kept copy instead of what the page holds. Nothing is lost: what the page holds now (when
   * it is unsaved and differs) is first kept as another offered copy; if that cannot be written,
   * nothing changes and the user is told.
   */
  async function restoreBackup(key) {
    if (!isOffered(key)) return;
    if (sa.book.wouldPreserve(key) &&
      !window.confirm("Show this kept copy instead? What you have now stays available as another kept copy.")) return;
    while (ed.inflight) await ed.inflight;
    if (!isOffered(key)) return;
    var begun = sa.book.beginRestore(key); // keeps the current state (with the editor's text) first
    if (!begun.ok) {
      setBanner("nobackup", "Couldn’t keep a copy of what you have now (this browser’s storage is full or blocked), " +
        "so nothing was restored.", "", [
          { id: "nobackup-dismiss", label: "OK", title: "Hide this message", onClick: function () { setBanner("nobackup", null); } }
        ]);
      return;
    }
    // The current state is safe: the editor drops its own text and follows the restored ideas.
    if (ed.id !== null) {
      if (ed.gone) {
        loadEditor(null);
      } else {
        ed.failed = null;
        ed.conflict = null;
        setBanner("conflict", null);
        setBanner("editor", null);
        fillFields(ed.base);
      }
    }
    await runWrite(function () { state.store.replaceAll(begun.nodes); });
    applyList(await state.store.list());
    clearTimeout(sa.timer);
    sa.timer = null;
    // the restored copy moves into this page's own backup; its old key goes only once that worked
    reportBackup(sa.book.finishRestore(key));
    showOffer();
    showSaveState();
  }

  function discardBackup(key) {
    if (!isOffered(key)) return;
    sa.book.discard(key); // with no offer left, this page's copy moves back to the base key
    showOffer();
  }

  function scheduleBackup() {
    if (!sa.book) return;
    clearTimeout(sa.timer);
    sa.timer = setTimeout(writeBackup, BACKUP_MS);
  }

  /** Write a pending backup now (the page is being hidden or closed). */
  function flushBackup() {
    if (sa.timer !== null) writeBackup();
  }

  /** The store's nodes plus the editor's text that is not applied yet (never lost to a crash). */
  function backupNodes() {
    var nodes = state.store.snapshot();
    if (ed.id !== null && ed.valuesFor === ed.id && !ed.gone && ed.base && isDirty()) {
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].id !== ed.id) continue;
        try {
          nodes[i] = window.IdeamapStore.mergeNode(nodes[i], buildChange(ed.base, editorValues()));
        } catch (e) { /* text the store refuses (its banner is up): the applied version is kept */ }
      }
    }
    return nodes;
  }

  function writeBackup() {
    clearTimeout(sa.timer);
    sa.timer = null;
    if (!sa.book) return;
    reportBackup(sa.book.write()); // removes this page's copy when nothing is unsaved
  }

  /** A backup that could not be written (storage blocked or full) is said once, never silently. */
  function reportBackup(ok) {
    if (ok) {
      setBanner("nobackup", null);
    } else if (!sa.noBackupDismissed) {
      setBanner("nobackup", "This browser can’t keep a backup of your changes. Save the file to keep them.", "", [
        { id: "nobackup-dismiss", label: "OK", title: "Hide this message", onClick: function () {
          sa.noBackupDismissed = true;
          setBanner("nobackup", null);
        } }
      ]);
    }
  }

  // -- save --

  /** Save the brainstorm as a file: the editor's text first, then the whole page with the ideas in it. */
  async function saveFile() {
    if (sa.saving || !sa.canSave) return;
    sa.saving = true;
    dom.save.attr("aria-busy", "true");
    try {
      if (!(await save(true))) { // the editor's text belongs in the file: an explicit retry
        refused();
        return;
      }
      writeBackup(); // the backup holds what is being saved, in case the save goes wrong
      var name = state.store.slug + ".html";
      var snap = null;
      var inPlace = false;
      if (typeof window.showSaveFilePicker === "function" && !(window.__ideamap && window.__ideamap.forceDownload)) {
        try {
          var handle = sa.handle || await window.showSaveFilePicker({
            suggestedName: name,
            types: [{ description: "HTML page", accept: { "text/html": [".html"] } }]
          });
          snap = saveSnapshot(); // after the dialog: everything up to now
          var writable = await handle.createWritable();
          try {
            await writable.write(snap.html);
            await writable.close();
          } catch (e) {
            try { await writable.abort(); } catch (e2) { /* already closed */ }
            throw e;
          }
          sa.handle = handle;
          inPlace = true;
        } catch (e) {
          if (e && e.name === "AbortError") return; // the user cancelled: nothing happens
          sa.handle = null; // anything else: the download below still saves the file
          if (window.console) console.warn("ideamap: saving in place failed, downloading instead", e);
        }
      }
      if (!inPlace) {
        snap = saveSnapshot();
        download(snap.html, name);
      }
      savedFile(snap, inPlace);
    } catch (e) {
      setBanner("editor", "Couldn’t save the file: " + ((e && e.message) || e) + ". Your changes are still here.");
    } finally {
      sa.saving = false;
      dom.save.attr("aria-busy", null);
      updateDirty();
    }
  }

  function saveSnapshot() {
    var slug = state.store.slug;
    var version = state.store.version();
    var nodes = state.store.snapshot();
    return {
      version: version,
      blockText: Model.dataBlockText(slug, nodes),
      html: window.IdeamapStore.buildSavedHtml(sa.pristine, nodes, slug)
    };
  }

  function download(html, name) {
    var url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    var a = h("a", { href: url, download: name, hidden: "", "data-transient": "" });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }

  /**
   * After a save: what was saved is clean, and backups follow the new file (the key of its data
   * block), so edits made after this are found when the saved file is reopened. This page's own
   * old copy is deleted when the file was written in place (the file holds it); a download cannot
   * be confirmed (it may have been cancelled), so that copy stays and is offered if the old file is
   * reopened. Copies still offered in the banner are other versions, not in the file: they stay.
   */
  function savedFile(snap, inPlace) {
    state.store.markClean(snap.version); // stays dirty if something changed after the snapshot
    clearTimeout(sa.timer);
    sa.timer = null;
    if (sa.book) {
      // under the new key: removed when nothing is unsaved, else what came after the snapshot
      reportBackup(sa.book.rebase(window.IdeamapStore.backupKey(state.store.slug, snap.blockText), inPlace));
    }
    setBanner("editor", null);
  }

  // ---- debug handle (used by browser checks) ----

  function exposeDebugHandle() {
    window.__ideamap = {
      mode: state.store.mode,
      nodes: function () { return state.nodes; },
      get selected() { return state.selected; },
      set selected(id) { select(id); },
      editor: function () {
        return { id: ed.id, dirty: isDirty(), saving: !!ed.inflight, conflict: !!ed.conflict, gone: ed.gone };
      },
      get focus() { return fx.focus; },
      get colorBy() { return state.colorBy; },
      set colorBy(value) { setColorBy(value); },
      stages: function () { return Object.fromEntries(state.stages); },
      unseen: function () { return Array.from(state.unseen); },
      get highlight() { return lg.highlight; },
      review: function () { return { pending: state.review.pending.slice(), changed: state.review.changed.slice() }; },
      backupKey: function () { return sa.book ? sa.book.ownKey() : null; },
      backupOffers: function () {
        return sa.book ? sa.book.offers().map(function (o) { return { key: o.key, saved: o.saved }; }) : [];
      },
      forceDownload: false
    };
  }

  // ---- start ----

  function start() {
    var embedded = readEmbedded();
    if (embedded === null) {
      state.store = window.IdeamapStore.createServerStore("");
    } else {
      sa.pristine = pristineCopy(); // before anything below changes the page
      state.store = window.IdeamapStore.createMemoryStore(embedded.nodes, embedded.slug);
    }
    state.colorBy = loadColorBy();
    buildLayout();
    buildEditor();
    window.addEventListener("storage", onSeenStorage); // another tab marked ideas seen
    fontFamily = window.getComputedStyle(dom.svg.node()).fontFamily || fontFamily;
    setupZoom();
    exposeDebugHandle();
    if (embedded === null) poll();
    else startStandalone(embedded);
  }

  start();
}());
