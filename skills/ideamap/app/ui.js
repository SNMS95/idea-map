/* ideamap UI: the zoomable left-to-right map and the editor panel beside it.
 *
 * Builds all markup inside #app and reads and writes the nodes through a store (store.js; never
 * fetch directly). Two modes, chosen by the page's #ideamap-data block:
 *   null      server mode: the folder behind `ideamap.py serve`, kept live by polling.
 *   the data  standalone mode (a shared file opened from disk): the ideas live in memory, a Save
 *             button writes a new copy of the file, and a localStorage backup survives a crash.
 * Sections, in order:
 *   constants and state · page layout · text fitting · render · zoom · peek · fold · selection ·
 *   banner · polling · local node updates · editor · focus and new terminal ·
 *   colour, legend, help and NEW · standalone mode · debug handle · start.
 *
 * Text that comes from idea files (titles, summaries, details, notes, the slug) is only ever
 * written with textContent (d3 .text()), form .value or into an SVG <title>; never innerHTML,
 * since shared files come from other people.
 */
(function () {
  "use strict";

  var d3 = window.d3;
  var Model = window.IdeamapModel;
  var hasOwn = Object.prototype.hasOwnProperty;

  // ---- constants and state ----

  var POLL_MS = 1500;
  var CHANGED_MS = 2000;            // how long an externally changed node keeps the "changed" class
  var ZOOM_STEP = 1.4;              // the + key multiplies the scale by this, the - key divides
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
    peek: { size: 12, weight: 400 }
  };
  // Highest priority first: only one banner shows at a time. "editor" (a failed save, add or
  // delete) shows as data-kind="error" but is a separate slot, so a poll clearing its own error
  // never clears the editor's. "focus" (Set/Clear focus failed) is its own slot too, below the
  // editor's, so it neither hides nor clears a refused save; it is dismissible.
  // "nobackup" (a backup could not be written) outranks the restore offer: it must be seen even
  // while an offer waits, and it is dismissible.
  // "merged" (Keep mine replaced the file's version of a section) is an info slot below the editor's, dismissible.
  var BANNER_ORDER = ["conflict", "editor", "merged", "focus", "export", "error", "nobackup", "backup", "skipped"];
  var BANNER_DATA_KIND = { editor: "error", focus: "error", export: "error" };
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
    detail: null,                   // "titles" | "summary"
    layout: [],                     // the visible d3 hierarchy nodes of the last render
    writing: 0,                     // store writes (update/create/remove) in flight
    writeGen: 0,                    // bumped when a write starts or ends: a poll that overlapped one is dropped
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
    if (state.store.exportFile) {
      dom.export = headerButton(header, "btn-export", "Export", "Download this map as one HTML file that anyone can " +
        "open in a browser. Full pages are in it, with their dated work log and commit messages.")
        .attr("hidden", "").on("click", function () { exportMap(); }); // shown once the server is known to have it
    }
    headerButton(header, "zoom-fit", "Fit", "Fit the map to the window (0)").on("click", zoomFit);
    buildHelpButton(header);
    if (state.store.mode === "standalone") {
      dom.dirty = header.append("span").attr("id", "dirty").attr("role", "status").attr("data-dirty", "false");
      dom.save = headerButton(header, "btn-save", "Save", "Save this brainstorm as an HTML file (Ctrl/Cmd+S)")
        .on("click", function () { saveFile(); });
    }

    var main = app.append("main");
    var wrap = main.append("div").attr("class", "map-wrap");
    dom.svg = wrap.append("svg").attr("id", "map").attr("role", "tree").attr("aria-label", "Idea map");
    // Safari sends a wheel event to an SVG only where SVG content is under the pointer (WebKit bugs 226683 and
    // 309779): this shape fills the map, so the wheel zooms over empty space too. It stays put when the map pans.
    dom.bg = dom.svg.append("rect").attr("class", "map-bg").attr("width", "100%").attr("height", "100%");
    dom.viewport = dom.svg.append("g").attr("class", "viewport");
    dom.links = dom.viewport.append("g").attr("class", "links");
    dom.nodes = dom.viewport.append("g").attr("class", "nodes");
    dom.peek = dom.viewport.append("g").attr("class", "peek-layer").attr("aria-hidden", "true"); // above every card
    dom.banner = wrap.append("div").attr("id", "banner").attr("role", "status").attr("hidden", "");
    buildHelpPanel(wrap);
    // The editor panel for the selected idea (see the editor section).
    dom.editor = main.append("aside").attr("id", "editor").attr("aria-label", "Idea editor");
    buildLegend(wrap);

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
    var stage = state.stages.get(id) || "not-started";
    var unseen = state.unseen.has(id);

    g.attr("data-id", id)
      .attr("data-kind", kind)
      .attr("data-status", status)
      .attr("data-stage", stage)
      .attr("data-new", unseen ? "true" : "false")
      .attr("data-folded", folded ? "true" : "false")
      .attr("data-orphan", orphan ? "true" : "false")
      .attr("aria-level", d.depth + 1)
      .attr("aria-label", Model.cardDescription(node || { id: id }, stage, unseen)); // never colour alone
    g.select("rect.halo").attr("x", -5).attr("y", -h / 2 - 5)
      .attr("width", CARD_W + 10).attr("height", h + 10).attr("rx", 12);
    g.select("rect.focus-ring").attr("x", -6).attr("y", -h / 2 - 6)
      .attr("width", CARD_W + 12).attr("height", h + 12).attr("rx", 13);

    var body = g.select("g.body");
    body.selectAll("*").remove();
    body.append("title").text(tooltipText(title, Model.cardFacts(stage, unseen), fields, orphan));
    body.append("rect").attr("class", "halo-select").attr("x", -3).attr("y", -h / 2 - 3)
      .attr("width", CARD_W + 6).attr("height", h + 6).attr("rx", 10);
    body.append("rect").attr("class", "card").attr("x", 0).attr("y", -h / 2)
      .attr("width", CARD_W).attr("height", h).attr("rx", kind === "question" ? 6 : 8);
    drawCardText(body, { title: title, kind: kind, status: status, orphan: orphan, settled: settledStage(stage) },
      str(fields.summary), shape.summaryRows);
    if (hasKids) drawFold(body, id, folded);
    if (unseen) drawNewBadge(body, h);
    if (stage === "in-progress") drawProgressMark(body, h);
  }

  /** Whether a stage gets the "✓" mark: a chosen option or a decided question. */
  function settledStage(stage) {
    return stage === "chosen" || stage === "decided";
  }

  function tooltipText(title, facts, fields, orphan) {
    var lines = [title, facts];
    if (orphan) {
      var parent = oneLine(fields.parent);
      lines.push(parent ? "⚠ Parent “" + parent + "” not found; shown under the root."
        : "⚠ No parent; shown under the root.");
    }
    return lines.join("\n");
  }

  var NEW_TEXT = "NEW: added since you last looked, not opened yet (select it to clear)";
  var NEW_BADGE = { w: 30, h: 13, right: 12 };

  /** The mark of an idea not opened yet (see the legend section): a small "NEW" pill on the card's top edge. */
  function drawNewBadge(body, h) {
    var badge = body.append("g").attr("class", "new-badge")
      .attr("transform", "translate(" + (CARD_W - NEW_BADGE.right - NEW_BADGE.w) + "," + (-h / 2 - NEW_BADGE.h / 2) + ")");
    badge.append("title").text(NEW_TEXT);
    badge.append("rect").attr("width", NEW_BADGE.w).attr("height", NEW_BADGE.h).attr("rx", NEW_BADGE.h / 2);
    badge.append("text").attr("x", NEW_BADGE.w / 2).attr("y", NEW_BADGE.h / 2).attr("dy", "0.35em")
      .attr("text-anchor", "middle").text("NEW");
  }

  // The in-progress cue sits on the card's bottom edge (1 unit lower), left of the NEW pill's column: clear of the
  // card's own text (it ends above h/2 - 4 at both heights), of the next card down (10 units below) and its NEW
  // pill, and of the fold toggle.
  var EDGE_MARK = { x: CARD_W - 80, dy: 1 };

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
   * lines. A title or summary longer than its lines ends with "…" (Model.wrapText).
   */
  function drawCardText(body, t, summary, summaryRows) {
    var marks = [];
    if (t.orphan) marks.push(["warn", "⚠"]);
    if (t.kind === "question") marks.push(["qmark", "?"]);
    if (t.settled) marks.push(["check", "✓"]);
    var x = marks.reduce(function (at, m) { return at + textWidth(m[1], FONTS.title) + 5; }, PAD_X);
    var titleLines = Model.wrapText(t.title, CARD_W - PAD_X - x, measureWith(FONTS.title), TITLE_LINES);
    var rows = summaryRows ? Model.wrapText(summary, CARD_W - 2 * PAD_X, measureWith(FONTS.summary), summaryRows) : [];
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
      appendText(body, "summary", FONTS.summary, PAD_X, ry + i * SUMMARY_STEP, line);
    });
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

  // No transition: repeated key presses must compound exactly (1.4 per press).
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
      .attr("data-stage", stage);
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
    takePages(result.pages);
    var focusChanged = takeFocusInfo(result); // tolerates a list without focus/project (standalone, older servers)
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
      computeStages();
      render();
      refreshFocusUi(); // the focused idea's title may have changed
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
   */

  var STATUSES = ["open", "chosen", "rejected", "parked"];
  var NEW_TITLE = "New idea";
  var KIND_LABELS = { topic: "Topic", question: "Question", option: "Option" };
  var VALUE_KEYS = ["title", "status", "summary", "details", "notes"];
  // text areas grow with their text by CSS where supported, else by autoGrow
  var FIELD_SIZING = !!(window.CSS && typeof window.CSS.supports === "function" && window.CSS.supports("field-sizing", "content"));

  var ed = {
    id: null,          // the idea shown, or null (the empty prompt)
    base: null,        // that idea as last loaded or saved: "unsaved" is measured against it
    inflight: null,    // the running save (a promise that never rejects), or null
    conflict: null,    // the file's current version while the conflict banner is up
    failed: null,      // the values of the last save that failed (not a conflict)
    failedReason: "",  // and why, for its banner
    gone: false,       // the idea was deleted on disk while the editor had unsaved edits
    busy: false,       // an add or delete is running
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

  /*
   * The panel, top to bottom: the kind, the save state and the "⋯" menu; the title; the status; the summary; the
   * buttons; and "Edit text", closed until opened, with the details (one Markdown text) and the user's notes.
   */
  function buildEditor() {
    var aside = dom.editor.node();
    edDom.empty = aside.appendChild(h("p", { class: "editor-empty" }, "Select an idea on the map to read it."));
    var form = edDom.form = aside.appendChild(h("form", { class: "editor-form", hidden: "", novalidate: "" }));

    var head = edDom.head = form.appendChild(h("div", { class: "editor-head" }));
    edDom.kind = head.appendChild(h("span", { class: "editor-kind" }));
    edDom.saveState = head.appendChild(h("span", { id: "save-state", class: "save-state", role: "status" }));
    buildMenu(head);

    edDom.title = oneLineBox(form.appendChild(h("textarea", {
      id: "f-title", rows: "1", autocomplete: "off", placeholder: "Untitled idea", "aria-label": "Title"
    })));
    edDom.status = form.appendChild(h("select", { id: "f-status", "aria-label": "Status" }));
    edDom.summary = oneLineBox(form.appendChild(h("textarea", {
      id: "f-summary", rows: "2", autocomplete: "off", "aria-label": "Summary",
      placeholder: "One to three plain sentences: what this idea is and why it matters"
    })));

    buildPageRow(form);
    edDom.actions = form.appendChild(h("div", { class: "editor-actions" }));
    buildFocusButton(edDom.actions); // server mode only
    edDom.addQuestion = edDom.actions.appendChild(h("button", {
      type: "button", id: "btn-add-question", title: "Add a question under this idea"
    }, "+ Question"));
    edDom.addOption = edDom.actions.appendChild(h("button", {
      type: "button", id: "btn-add-option", title: "Add an option under this idea"
    }, "+ Option"));
    buildCopyBox(form); // server mode only

    edDom.text = form.appendChild(h("details", { id: "edit-text", class: "edit-text" }));
    edDom.text.appendChild(h("summary", {}, "Edit text"));
    edDom.details = labelled(edDom.text, "Details", h("textarea", {
      id: "f-details", rows: "8", placeholder: "The idea in full (Markdown; a ### line starts a section)"
    }));
    edDom.notes = labelled(edDom.text, "Your notes", h("textarea", {
      id: "f-notes", rows: "4", placeholder: "Claude reads your notes but never edits them."
    }));
    edDom.confirm = null;

    form.addEventListener("submit", function (event) { event.preventDefault(); }); // never a page load
    form.addEventListener("change", function () { save(false); });
    form.addEventListener("focusout", function () { save(false); });
    form.addEventListener("input", function (event) {
      autoGrow(event.target);
      if (ed.conflict) showConflictBanner();
      showSaveState();
    });
    edDom.text.addEventListener("toggle", growAll); // a hidden field cannot be measured
    if (!FIELD_SIZING) window.addEventListener("resize", growAll);
    edDom.addQuestion.addEventListener("click", function () { addChild("question"); });
    edDom.addOption.addEventListener("click", function () { addChild("option"); });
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

  /** A text area for a value that is one line in the file: it wraps, but Enter saves and a pasted line break is a space. */
  function oneLineBox(box) {
    box.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      if (!event.shiftKey) save(true);
    });
    box.addEventListener("input", function () {
      if (!/\n/.test(box.value)) return;
      var from = box.selectionStart; // the same length, so the caret stays
      var to = box.selectionEnd;
      box.value = box.value.replace(/\n/g, " ");
      box.setSelectionRange(from, to);
    });
    return box;
  }

  /** Grow a text area to its text where CSS field-sizing is not supported (capped by its max-height). */
  function autoGrow(el) {
    if (FIELD_SIZING || !el || el.tagName !== "TEXTAREA" || !el.getClientRects().length) return; // not shown: not measurable
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = (el.scrollHeight + el.offsetHeight - el.clientHeight) + "px";
  }

  function growAll() {
    [edDom.title, edDom.summary, edDom.details, edDom.notes].forEach(autoGrow);
  }

  // -- the "⋯" menu: what is rarely needed --

  function buildMenu(head) {
    edDom.menuBtn = head.appendChild(h("button", {
      type: "button", id: "btn-menu", "aria-label": "More actions", title: "More actions",
      "aria-expanded": "false", "aria-controls": "idea-menu"
    }, "⋯"));
    edDom.menu = head.appendChild(h("div", { id: "idea-menu", role: "group", "aria-label": "More actions", hidden: "" }));
    edDom.file = edDom.menu.appendChild(h("p", { class: "menu-file" }));
    buildTerminalItems(edDom.menu); // server mode only
    edDom.deleteBtn = edDom.menu.appendChild(h("button", {
      type: "button", id: "btn-delete", title: "Delete this idea and everything under it"
    }, "Delete…"));
    edDom.menuBtn.addEventListener("click", function () { toggleMenu(edDom.menu.hidden); });
    edDom.deleteBtn.addEventListener("click", openConfirm);
    head.addEventListener("keydown", function (event) {
      if (event.key !== "Escape" || edDom.menu.hidden) return;
      event.preventDefault();
      toggleMenu(false);
      edDom.menuBtn.focus();
    });
    document.addEventListener("pointerdown", function (event) {
      if (!edDom.menu.hidden && !head.contains(event.target)) toggleMenu(false);
    });
  }

  function toggleMenu(open) {
    edDom.menu.hidden = !open;
    edDom.menuBtn.setAttribute("aria-expanded", open ? "true" : "false");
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
      summary: Model.cleanValue(edDom.summary.value),
      details: bodyText(edDom.details.value),
      notes: bodyText(edDom.notes.value)
    };
  }

  function nodeValues(node) {
    var fields = (node && node.fields) || {};
    return {
      title: Model.cleanValue(str(fields.title)),
      status: str(fields.status),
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
    function put(key, value) { // defineProperty, so a field named "__proto__" is just a field
      Object.defineProperty(fields, key, { value: value, enumerable: true, writable: true, configurable: true });
    }
    Object.keys(stored).forEach(function (key) { put(key, stored[key]); });
    ["title", "status", "summary"].forEach(function (key) {
      // a key the file lacks is only added when the user set it (an empty status would be refused)
      if (hasOwn.call(fields, key) || values[key] !== old[key]) put(key, values[key]);
    });
    return { fields: fields, details: values.details, notes: values.notes };
  }

  function setValue(control, value) {
    if (control.value !== value) control.value = value; // unchanged fields keep their caret
  }

  /** The status choices, plus `current` when it is not one of them; then select `current`. */
  function setStatusOptions(current) {
    var select = edDom.status;
    var options = STATUSES.indexOf(current) >= 0 ? STATUSES : STATUSES.concat([current]);
    var have = Array.prototype.map.call(select.options, function (o) { return o.value; });
    if (have.join("\n") !== options.join("\n")) {
      select.textContent = "";
      options.forEach(function (value) {
        // a hand-written value the app does not know stays selectable, so saving keeps it
        select.appendChild(h("option", { value: value }, value || "(none)"));
      });
    }
    setValue(select, current);
  }

  /** Show `node`'s values (all of them, or only `keys`) in the fields. */
  function fillFields(node, keys) {
    var fields = node.fields || {};
    var raw = {
      title: str(fields.title), status: str(fields.status), summary: str(fields.summary),
      details: str(node.details), notes: str(node.notes)
    };
    (keys || VALUE_KEYS).forEach(function (key) {
      if (key === "status") setStatusOptions(raw.status);
      else setValue(edDom[key], raw[key]);
    });
    growAll();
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
    toggleMenu(false);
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
    updateActions();
    if (!node) return;
    var kind = str(node.fields && node.fields.kind);
    edDom.kind.textContent = hasOwn.call(KIND_LABELS, kind) ? KIND_LABELS[kind] : kind || "Idea";
    edDom.file.textContent = "File: " + id + ".md";
    fillFields(node);
    ed.valuesFor = id; // the fields now hold this idea's text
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
      updateActions();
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
   * also re-sends a save that failed before. -> promise of whether the editor is now clean.
   */
  async function save(explicit) {
    while (ed.inflight) await ed.inflight; // one PUT at a time (no await between here and the PUT)
    if (ed.id === null) return true;
    // A blur fired while loadEditor switches ideas: the fields still hold another idea's text, and
    // sending it would write that text into this idea's file. Never send it.
    if (ed.valuesFor !== ed.id) return false;
    if (ed.conflict || ed.gone || !ed.base) return false;
    var values = editorValues();
    if (sameValues(values, nodeValues(ed.base))) {
      showSaveState();
      return true;
    }
    if (!explicit && ed.failed && sameValues(values, ed.failed)) return false;
    var id = ed.id;
    var base = ed.base;
    var change = buildChange(base, values);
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
    if (untouched.indexOf("details") < 0 && merged.text !== mine.details) {
      setValue(edDom.details, merged.text);
      autoGrow(edDom.details);
    }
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
    var kept = editorValues();
    var last = nodeValues(ed.base);
    if (kept.details !== last.details || kept.notes !== last.notes) edDom.text.open = true; // that text must be in sight
    setBanner("editor", "“" + shownTitle() + "” was deleted on disk. Your unsaved text is still in the editor: " +
      "copy what you need, then select another idea.");
    showSaveState();
    updateActions();
  }

  function setLocked(locked) {
    [edDom.title, edDom.summary, edDom.details, edDom.notes].forEach(function (c) { c.readOnly = locked; });
    edDom.status.disabled = locked;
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
    toggleMenu(false);
    closeConfirm();
    var n = Model.descendants(state.tree, ed.id).length;
    var box = edDom.confirm = h("div", { id: "confirm", role: "alertdialog", "aria-label": "Confirm delete" });
    box.appendChild(h("p", {}, "Delete “" + shownTitle() + "” and " + n + " nested idea(s)?"));
    var buttons = box.appendChild(h("div", { class: "confirm-buttons" }));
    var no = buttons.appendChild(h("button", { type: "button", id: "confirm-no" }, "Cancel"));
    var yes = buttons.appendChild(h("button", { type: "button", id: "confirm-yes" }, "Delete"));
    no.addEventListener("click", function () {
      closeConfirm();
      edDom.menuBtn.focus();
    });
    yes.addEventListener("click", confirmDelete);
    box.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        closeConfirm();
        edDom.menuBtn.focus();
      }
    });
    edDom.form.insertBefore(box, edDom.head.nextSibling);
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

  /* ===== the full page of an idea ===== */
  /*
   * Every idea has a page (store.pageUrl, opened in a new tab): its own text, or the write-up Claude keeps in
   * pages/<id>.html, with the work log below. list() says which ideas have a write-up. The second button only asks
   * for one: the prompt hook tells Claude on the next message, so the panel says that it is waiting.
   * A shared file has only the pages it was exported with, and nobody to ask. With an older server (no `pages` in
   * the list) the row and the Export button, which came with it, stay hidden.
   */
  var px = {
    pages: null,        // {id: when its write-up was written} from the last list(), or null: no pages here
    asked: new Map()    // id -> what `pages` said when a write-up was asked for; gone once that changes
  };

  function pageTime(id) {
    return px.pages !== null && Object.prototype.hasOwnProperty.call(px.pages, id) ? px.pages[id] : null;
  }

  function takePages(pages) {
    px.pages = pages || null;
    if (dom.export) dom.export.attr("hidden", px.pages === null ? "" : null);
    px.asked.forEach(function (before, id) { if (pageTime(id) !== before) px.asked.delete(id); });
  }

  function buildPageRow(form) {
    edDom.pageRow = form.appendChild(h("div", { class: "editor-actions", hidden: "" }));
    edDom.pageLink = edDom.pageRow.appendChild(h("a", { // its href is set per idea (updatePageRow)
      id: "btn-page", class: "button primary", target: "_blank", rel: "noopener",
      title: "This idea in full, with its work log, in a new tab"
    }, "Open full page ↗"));
    edDom.expandBtn = edDom.pageRow.appendChild(h("button", { type: "button", id: "btn-expand" }));
    edDom.pageState = form.appendChild(h("p", { id: "page-state", class: "copy-state", role: "status" }));
    edDom.expandBtn.addEventListener("click", askForPage);
  }

  function updatePageRow() {
    var id = ed.id;
    var url = px.pages !== null && id !== null && !ed.gone ? state.store.pageUrl(id) : null;
    edDom.pageRow.hidden = url === null;
    if (url === null) {
      setText(edDom.pageState, "");
      return;
    }
    setAttr(edDom.pageLink, "href", url);
    edDom.expandBtn.hidden = !state.store.expand;
    var written = pageTime(id) !== null;
    setText(edDom.expandBtn, written ? "Ask Claude to update it" : "Ask Claude to write it up");
    setAttr(edDom.expandBtn, "title", "Claude " + (written ? "updates" : "writes") + " the page on your next message to it");
    setText(edDom.pageState, px.asked.has(id)
      ? "Asked: Claude " + (written ? "updates" : "writes") + " the page on your next message." : "");
  }

  async function askForPage() {
    var id = ed.id;
    if (id === null || ed.gone || px.pages === null) return;
    var before = pageTime(id);
    try {
      await state.store.expand(id);
      px.asked.set(id, before);
      updatePageRow();
    } catch (err) {
      if (id === ed.id) setText(edDom.pageState, "Couldn’t ask for it: " + ((err && err.message) || err) + ".");
    }
  }

  /** Download the map as one file: the editor's text first, so the file has it. */
  async function exportMap() {
    if (dom.export.attr("aria-busy")) return;
    dom.export.attr("aria-busy", "true");
    try {
      if (!(await save(true))) {
        refused();
        return;
      }
      download(await state.store.exportFile(), state.store.slug + ".html");
      setBanner("export", null);
    } catch (err) {
      setBanner("export", "Couldn’t export the map: " + ((err && err.message) || err) + ".", "", [
        { id: "export-dismiss", label: "OK", title: "Hide this message", onClick: function () { setBanner("export", null); } }
      ]);
    } finally {
      dom.export.attr("aria-busy", null);
    }
  }

  /* ===== focus and new terminal (server mode only) ===== */
  /*
   * The focus is the idea Claude works on next; the server keeps it per user, outside the
   * brainstorm (PUT/DELETE /api/focus), and list() reports it. The map marks the focused idea
   * (.focus, data-focus) and the path from the root down to it (.on-focus-path, data-onpath, and the
   * links between those ideas); the header chip names it. For the idea in the editor:
   *  - the button "Set focus" / "Clear focus" (store.setFocus / store.clearFocus), applied at once on success;
   *    a failure says the server's reason in its own banner slot (never the editor's).
   *  - in the "⋯" menu, "Open in new terminal": a claude-cli:// link that opens Claude Code in the project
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
    updateActions();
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

  function buildFocusButton(row) {
    if (!canFocus()) return;
    fxDom.focusBtn = row.appendChild(h("button", { type: "button", id: "btn-focus" }, "Set focus"));
    fxDom.focusBtn.addEventListener("click", function () { changeFocus(false); });
  }

  function buildTerminalItems(menu) {
    if (!canFocus()) return;
    fxDom.newTerm = menu.appendChild(h("a", { // its href is set per idea (updateActions)
      id: "btn-newterm", class: "button", rel: "noopener", hidden: "",
      title: "Open Claude Code in a new terminal, in the project, with a first prompt for this idea typed in (not sent)"
    }, "Open in new terminal"));
    fxDom.copyBtn = menu.appendChild(h("button", {
      type: "button", id: "btn-copycmd", hidden: "",
      title: "Copy a shell command that starts Claude Code in the project on this idea"
    }, "Copy start command"));
    fxDom.installBtn = menu.appendChild(h("button", {
      type: "button", id: "btn-copyinstall", hidden: "",
      title: "Open in new terminal needs the ideamap plugin installed in Claude Code: run this command once, in a terminal"
    }, "Copy install command (needed once)"));
    fxDom.newTerm.addEventListener("click", function () { toggleMenu(false); });
    fxDom.copyBtn.addEventListener("click", function () { copyCommand("start"); });
    fxDom.installBtn.addEventListener("click", function () { copyCommand("install"); });
  }

  /** Where a copied command is confirmed, or shown to copy by hand. */
  function buildCopyBox(form) {
    if (!canFocus()) return;
    fxDom.copyState = form.appendChild(h("p", { id: "copy-state", class: "copy-state", role: "status" }));
    fxDom.cmd = form.appendChild(h("input", {
      type: "text", id: "start-cmd", readonly: "", hidden: "", spellcheck: "false", autocomplete: "off",
      "aria-label": "Start command (copy it from here)"
    }));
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

  function setText(el, text) {
    if (el.textContent !== text) el.textContent = text; // an unchanged status is not announced again
  }

  function setAttr(el, name, value) {
    if (value === null) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  /** Which actions the shown idea has, and what they say: the focus button and the "⋯" menu's items. */
  function updateActions() {
    var id = ed.id;
    edDom.deleteBtn.hidden = id === ROOT_ID; // the root cannot be deleted
    var info = canFocus() && !ed.gone ? startInfo(id) : null;
    edDom.menuBtn.hidden = !info && id === ROOT_ID; // nothing in it
    updatePageRow();
    if (!canFocus()) return;
    var isFocus = id !== null && id === fx.focus;
    var label = isFocus ? "Clear focus" : "Set focus";
    if (fxDom.focusBtn.textContent !== label) fxDom.focusBtn.textContent = label;
    setAttr(fxDom.focusBtn, "title", isFocus ? "Claude stops working on this idea" : "Claude works on this idea next");
    fxDom.focusBtn.disabled = id === null || ed.gone || fx.busy;
    fxDom.newTerm.hidden = !info;
    fxDom.copyBtn.hidden = !info;
    fxDom.installBtn.hidden = !(info && info.install);
    setAttr(fxDom.newTerm, "href", info ? info.link : null);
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
    updateActions();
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
    toggleMenu(false);
    edDom.menuBtn.focus(); // the menu item that had it is hidden now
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

  /* ===== colour, legend, help and NEW ===== */
  /*
   * What the colours and marks mean, in the app itself (Model.STAGES, Model.MARKS and Model.HELP are the one
   * source of the words):
   *  - Every card has data-stage, and the CSS colours it.
   *  - The legend (bottom left of the map; closed until opened, then remembered) has one row per stage with its
   *    count, and "Mark all seen". A row click highlights its ideas and dims the rest (again, or Escape, clears;
   *    not saved). Polls only change the counts' text: the legend is never rebuilt by a poll.
   *  - The "?" header button opens the help panel: the words, the stages and the marks on the cards. Escape closes
   *    it and puts the focus back on "?".
   *  - NEW: localStorage["ideamap:seen:<slug>"] lists the ids already seen (Model.SEEN_CAP at most). The
   *    first visit to a brainstorm records every idea as seen, so nothing is badged; later ideas are badged
   *    until selected (or "Mark all seen"). Without storage there are no badges. The exported page uses the
   *    same key with the slug of its data block.
   * Every storage access goes through storageGet/storageSet (never throws); the page works without it.
   */

  var LEGEND_KEY = "ideamap:legend";
  var SEEN_PREFIX = "ideamap:seen:";
  var lg = {
    open: false,
    highlight: null,                // the stage id highlighted, or null
    entries: new Map(),             // id -> {button, count} of the rows
    help: false                     // the help panel is shown
  };
  var lgDom = {};
  var nw = { key: null, seen: [], enabled: false };

  function stageOf(id) {
    return state.stages.get(id) || "not-started";
  }

  function computeStages() {
    var stages = new Map();
    state.byId.forEach(function (node, id) { stages.set(id, Model.stageOf(node, state.tree, state.nodes)); });
    state.stages = stages;
  }

  // -- the legend --

  function buildLegend(wrap) {
    var box = lgDom.box = wrap.append("section").attr("id", "legend").attr("aria-label", "Legend").node();
    lgDom.toggle = box.appendChild(h("button", {
      type: "button", id: "legend-toggle", "aria-controls": "legend-body", title: "Show or hide the legend"
    }, "Legend"));
    var body = lgDom.body = box.appendChild(h("div", { id: "legend-body" }));

    body.appendChild(h("p", { class: "legend-hint" }, "Click a row to highlight those ideas."));
    lgDom.list = body.appendChild(h("ul", { id: "legend-entries" }));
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
    setLegendOpen(storageGet(LEGEND_KEY) === "open", false);
    buildLegendEntries();
    document.addEventListener("keydown", onHighlightEscape, true); // capture: it sees the panels before they close
  }

  /**
   * Escape anywhere clears the legend's highlight, unless something else uses this Escape. In order: the legend
   * itself (its own handler), an open help panel (it closes first), the delete confirmation, and a field or
   * control of the editor. Only an Escape that cleared the highlight is consumed.
   */
  function onHighlightEscape(event) {
    if (event.key !== "Escape" || event.defaultPrevented || lg.highlight === null) return;
    var target = event.target;
    if (target && target.nodeType === 1 && lgDom.box.contains(target)) return;
    if (lg.help || edDom.confirm) return;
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

  function buildLegendEntries() {
    Model.STAGES.forEach(function (entry) {
      var li = lgDom.list.appendChild(h("li"));
      var button = li.appendChild(h("button", {
        type: "button", class: "legend-entry", "data-value": entry.id, "aria-pressed": "false", title: entry.meaning
      }));
      button.appendChild(stageSwatch(entry.id));
      button.appendChild(h("span", { class: "legend-name" }, entry.label));
      var count = button.appendChild(h("span", { class: "legend-count" }, "")); // set (with the label) just below
      button.addEventListener("click", function () { setHighlight(lg.highlight === entry.id ? null : entry.id); });
      lg.entries.set(entry.id, { button: button, count: count, label: entry.label });
    });
    updateLegendCounts();
  }

  /** A small card in a stage's colours, with the mark a card of that stage has. */
  function stageSwatch(id) {
    var swatch = h("span", { class: "stage-swatch", "data-stage": id, "aria-hidden": "true" }, settledStage(id) ? "✓" : "");
    if (id === "in-progress") swatch.appendChild(progressIcon());
    return swatch;
  }

  /** The counts (and the NEW count): text changes only, nothing is rebuilt and the focus stays where it is. */
  function updateLegendCounts() {
    if (!lgDom.list) return;
    var counts = new Map();
    state.byId.forEach(function (_node, id) { counts.set(stageOf(id), (counts.get(stageOf(id)) || 0) + 1); });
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
    lgDom.seenAll.hidden = !nw.enabled || unseen === 0;
  }

  /** Highlight the ideas whose stage is `value` (null: none); never saved. */
  function setHighlight(value) {
    lg.highlight = value;
    applyHighlight();
  }

  function isDimmed(id) {
    return lg.highlight !== null && stageOf(id) !== lg.highlight;
  }

  /** The dimming, the rows' pressed state and the map's data-highlight; classes only, no redraw. */
  function applyHighlight() {
    dom.svg.attr("data-highlight", lg.highlight);
    lg.entries.forEach(function (entry, id) { entry.button.setAttribute("aria-pressed", id === lg.highlight ? "true" : "false"); });
    dom.nodes.selectAll("g.node").classed("dim", function (d) { return isDimmed(d.data); });
    dom.links.selectAll("path.link").classed("dim", function (l) { return isDimmed(l.target.data) || isDimmed(l.source.data); });
  }

  // Tiny pictures of the marks for the help panel: [tag, attributes, text?], drawn with createElementNS.
  var CARD_ICON = ["rect", { class: "ic-card", x: 4, y: 4, width: 26, height: 14, rx: 3 }];
  var MARK_ICONS = {
    selected: [["rect", { class: "ic-halo", x: 2, y: 2, width: 30, height: 18, rx: 5 }], CARD_ICON,
      ["rect", { class: "ic-selected", x: 4, y: 4, width: 26, height: 14, rx: 3 }]],
    focus: [CARD_ICON, ["rect", { class: "ic-focus", x: 1.5, y: 1.5, width: 31, height: 19, rx: 5 }]],
    "on-path": [["line", { class: "ic-path-link", x1: 0, y1: 11, x2: 4, y2: 11 }], CARD_ICON,
      ["rect", { class: "ic-onpath", x: 1.5, y: 1.5, width: 31, height: 19, rx: 5 }]],
    "new": [["rect", { class: "ic-new", x: 2, y: 4, width: 30, height: 13, rx: 6.5 }],
      ["text", { class: "ic-new-text", x: 17, y: 10.5, dy: "0.35em", "text-anchor": "middle" }, "NEW"]],
    changed: [["rect", { class: "ic-changed", x: 2, y: 2, width: 30, height: 18, rx: 5 }], CARD_ICON],
    chosen: [["text", { class: "ic-glyph", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "✓"]],
    rejected: [["text", { class: "ic-rejected", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "Abc"],
      ["line", { class: "ic-strike", x1: 6, y1: 11, x2: 28, y2: 11 }]],
    parked: [["rect", { class: "ic-card ic-parked", x: 4, y: 4, width: 26, height: 14, rx: 3 }]],
    question: [["text", { class: "ic-qmark", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "?"]],
    orphan: [["text", { class: "ic-warn", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "⚠"]],
    fold: [["circle", { class: "ic-fold", cx: 17, cy: 11, r: 7 }],
      ["text", { class: "ic-fold-text", x: 17, y: 11, dy: "0.35em", "text-anchor": "middle" }, "−"]],
    "in-progress": [["rect", { class: "ic-card ic-progress-card", x: 4, y: 4, width: 26, height: 14, rx: 3 }]]
  };

  var SVG_NS = "http://www.w3.org/2000/svg";

  function svgPart(parent, tag, attrs) {
    var el = parent.appendChild(document.createElementNS(SVG_NS, tag));
    Object.keys(attrs).forEach(function (key) { el.setAttribute(key, attrs[key]); });
    return el;
  }

  function svgBox(cls, width, height, viewBox) {
    var svg = document.createElementNS(SVG_NS, "svg");
    var attrs = { class: cls, width: width, height: height, viewBox: viewBox, "aria-hidden": "true" };
    Object.keys(attrs).forEach(function (key) { svg.setAttribute(key, attrs[key]); });
    return svg;
  }

  /** The half-filled circle of an idea in progress, as on its card, centred on (0, 0). */
  function progressParts(parent) {
    svgPart(parent, "circle", { class: "progress-ring", r: 4.5 });
    svgPart(parent, "path", { class: "progress-half", d: "M0,-4.5 A4.5,4.5 0 0 0 0,4.5 Z" });
  }

  function progressIcon() {
    var svg = svgBox("progress-icon", "20", "12", "-11 -6 22 12");
    progressParts(svg);
    return svg;
  }

  function markIcon(id) {
    var svg = svgBox("mark-icon", "34", "22", "0 0 34 22");
    (hasOwn.call(MARK_ICONS, id) ? MARK_ICONS[id] : []).forEach(function (part) {
      var el = svgPart(svg, part[0], part[1]);
      if (part[2] !== undefined) el.textContent = part[2];
    });
    if (id === "in-progress") progressParts(svgPart(svg, "g", { transform: "translate(25,18)" }));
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
      if (entry.title !== "Stage") return;
      var stages = dd.appendChild(h("ul", { class: "mark-list" }));
      Model.STAGES.forEach(function (row) { helpRow(stages, stageSwatch(row.id), row.label, row.meaning); });
    });
    list.appendChild(h("dt", {}, "Marks on the cards"));
    var marks = list.appendChild(h("dd")).appendChild(h("ul", { class: "mark-list", id: "help-marks" }));
    Model.MARKS.forEach(function (m) { helpRow(marks, markIcon(m.id), m.symbol, m.meaning); });
    close.addEventListener("click", function () { toggleHelp(false, true); });
    panel.addEventListener("keydown", function (event) {
      if (event.key === "Escape") toggleHelp(false, true);
    });
  }

  function helpRow(list, icon, name, meaning) {
    var li = list.appendChild(h("li"));
    li.appendChild(icon);
    var text = li.appendChild(h("span"));
    text.appendChild(h("strong", {}, name + ". "));
    text.appendChild(document.createTextNode(meaning));
  }

  /** Show or hide the help panel; with `moveFocus`, opening focuses it and closing puts the focus back on "?". */
  function toggleHelp(open, moveFocus) {
    lg.help = open;
    lgDom.help.hidden = !open;
    lgDom.helpBtn.setAttribute("aria-expanded", open ? "true" : "false");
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
    if (hadFocus && lgDom.seenAll.hidden) lgDom.toggle.focus(); // a hidden button would drop the focus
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
   * What the page's data block holds: null (server mode), or {text, slug, nodes, pages, error}. Found
   * through the DOM, never by searching the page's text (the scripts mention the tag in comments).
   */
  function readEmbedded() {
    var el = document.getElementById("ideamap-data");
    var text = el ? el.textContent : "null";
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return { text: text, slug: "", nodes: [], pages: {}, error: "its data is not valid JSON" };
    }
    if (data === null) return null;
    var slug = isObject(data) && typeof data.slug === "string" && /^[a-z0-9-]+$/.test(data.slug) ? data.slug : "";
    try {
      if (!isObject(data) || data.format !== 1) throw new Error("unsupported data format");
      if (!slug) throw new Error("invalid slug");
      var nodes = window.IdeamapStore.normalizeNodes(data.nodes);
      return { text: text, slug: slug, nodes: nodes, pages: window.IdeamapStore.normalizePages(data.pages, nodes), error: "" };
    } catch (e) {
      return { text: text, slug: slug, nodes: [], pages: {}, error: (e && e.message) || String(e) };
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
    var pages = state.store.pages();
    return {
      version: version,
      blockText: Model.dataBlockText(slug, nodes, pages),
      html: window.IdeamapStore.buildSavedHtml(sa.pristine, nodes, slug, pages)
    };
  }

  /** Offer `html` (text or a Blob) as a download called `name`. */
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
      stages: function () { return Object.fromEntries(state.stages); },
      unseen: function () { return Array.from(state.unseen); },
      get highlight() { return lg.highlight; },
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
      state.store = window.IdeamapStore.createMemoryStore(embedded.nodes, embedded.slug, embedded.pages);
    }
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
