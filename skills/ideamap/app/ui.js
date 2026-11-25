/* ideamap UI: the zoomable left-to-right map.
 *
 * Builds all markup inside #app, reads the nodes through a store (store.js; never fetch directly)
 * and keeps the map live by polling. Sections, in order:
 *   constants and state · page layout · text fitting · render · zoom · fold · selection ·
 *   banner · polling · debug handle · start.
 *
 * Text that comes from idea files (titles, summaries, the slug) is only ever written with
 * textContent (d3 .text()) or into an SVG <title>; never innerHTML, since shared files come from
 * other people.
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
  var SCALE_EXTENT = [0.1, 3];
  var FIT_PADDING = 40;
  var FIT_MAX_SCALE = 1.5;
  var NODE_SIZE = [56, 240];        // [vertical step between siblings, horizontal step per depth]
  var CARD_W = 200;
  var CARD_H_SHORT = 30;            // title only
  var CARD_H_TALL = 46;             // title + second row; < NODE_SIZE[0], so cards never touch
  var PAD_X = 10;
  var FOLD_R = 8;
  var MOVE_MS = 250;                // layout changes (fold, added/removed ideas) slide into place
  var FONTS = {
    title: { size: 13, weight: 600 },
    summary: { size: 11.5, weight: 400 },
    notes: { size: 10.5, weight: 600 }
  };
  // Highest priority first: only one banner shows at a time.
  var BANNER_ORDER = ["conflict", "error", "backup", "skipped"];
  var NO_ROOT_MESSAGE = "This brainstorm has no root idea (root.md), so there is nothing to draw.";

  var state = {
    store: null,
    nodes: [],                      // as the store last listed them
    byId: new Map(),
    tree: { root: null, children: {}, orphans: [] },
    orphans: new Set(),
    loaded: false,                  // a list() has succeeded at least once
    fitted: false,                  // the initial fit has happened
    folded: new Set(),
    selected: null,
    changedUntil: new Map(),        // id -> time (ms) until which it is shown as changed
    detail: null,                   // "titles" | "summary" | "notes"
    layout: []                      // the visible d3 hierarchy nodes of the last render
  };
  var banners = {};                 // kind -> {text, detail}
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
    var zoomBox = header.append("div").attr("class", "zoom").attr("role", "group").attr("aria-label", "Zoom");
    headerButton(zoomBox, "zoom-out", "−", "Zoom out").on("click", function () { zoomBy(1 / ZOOM_STEP); });
    headerButton(zoomBox, "zoom-in", "+", "Zoom in").on("click", function () { zoomBy(ZOOM_STEP); });
    headerButton(zoomBox, "zoom-fit", "Fit", "Fit the map to the window").on("click", zoomFit);

    var main = app.append("main");
    var wrap = main.append("div").attr("class", "map-wrap");
    dom.svg = wrap.append("svg").attr("id", "map").attr("role", "tree").attr("aria-label", "Idea map");
    dom.viewport = dom.svg.append("g").attr("class", "viewport");
    dom.links = dom.viewport.append("g").attr("class", "links");
    dom.nodes = dom.viewport.append("g").attr("class", "nodes");
    dom.banner = wrap.append("div").attr("id", "banner").attr("role", "status").attr("hidden", "");
    // The editor panel for the selected idea lives here (filled in by the editor code).
    dom.editor = main.append("aside").attr("id", "editor").attr("hidden", "");

    dom.svg.on("click.select", function (event) {
      if (event.target === dom.svg.node()) select(null); // a click on empty map space
    });
  }

  function headerButton(parent, id, label, tooltip) {
    return parent.append("button").attr("type", "button").attr("id", id)
      .attr("title", tooltip).attr("aria-label", tooltip).text(label);
  }

  // ---- text fitting (SVG text has no ellipsis, so titles are measured and cut here) ----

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

  /** `text` cut with an ellipsis so it fits `maxWidth` px -> {text, width}. */
  function fitText(text, font, maxWidth) {
    var full = textWidth(text, font);
    if (full <= maxWidth) return { text: text, width: full };
    var chars = Array.from(text); // code points: never split an emoji
    var lo = 0;
    var hi = chars.length;
    while (lo < hi) { // the longest prefix that still fits with "…"
      var mid = (lo + hi + 1) >> 1;
      if (textWidth(chars.slice(0, mid).join("").trimEnd() + "…", font) <= maxWidth) lo = mid;
      else hi = mid - 1;
    }
    var cut = chars.slice(0, lo).join("").trimEnd() + "…";
    return { text: cut, width: textWidth(cut, font) };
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
      return;
    }
    var hierarchy = d3.hierarchy(state.tree.root, function (id) {
      return isFolded(id) ? null : kidsOf(id);
    });
    d3.tree().nodeSize(NODE_SIZE)(hierarchy);
    state.layout = hierarchy.descendants();
    renderLinks(hierarchy.links());
    renderNodes(state.layout);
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
    // The change glow sits outside the redrawn body so a redraw does not restart its fade.
    entered.append("rect").attr("class", "halo");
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

    var summary = state.detail === "titles" ? "" : oneLine(fields.summary);
    var notes = state.detail === "notes" ? notesCount(node && node.notes) : 0;
    var tall = summary !== "" || notes > 0;
    var h = tall ? CARD_H_TALL : CARD_H_SHORT;

    g.attr("data-id", id)
      .attr("data-kind", kind)
      .attr("data-status", status)
      .attr("data-folded", folded ? "true" : "false")
      .attr("data-orphan", orphan ? "true" : "false")
      .attr("aria-level", d.depth + 1)
      .attr("aria-label", title);
    g.select("rect.halo").attr("x", -5).attr("y", -h / 2 - 5)
      .attr("width", CARD_W + 10).attr("height", h + 10).attr("rx", 12);

    var body = g.select("g.body");
    body.selectAll("*").remove();
    body.append("title").text(tooltipText(title, fields, orphan));
    body.append("rect").attr("class", "halo-select").attr("x", -3).attr("y", -h / 2 - 3)
      .attr("width", CARD_W + 6).attr("height", h + 6).attr("rx", 10);
    body.append("rect").attr("class", "card").attr("x", 0).attr("y", -h / 2)
      .attr("width", CARD_W).attr("height", h).attr("rx", kind === "question" ? 6 : 8);
    drawTitle(body, title, kind, status, orphan, tall ? -8 : 0);
    if (tall) drawSecondRow(body, summary, notes, 10);
    if (hasKids) drawFold(body, id, folded);
  }

  function tooltipText(title, fields, orphan) {
    var lines = [title];
    if (orphan) {
      var parent = oneLine(fields.parent);
      lines.push(parent ? "⚠ Parent “" + parent + "” not found; shown under the root."
        : "⚠ No parent; shown under the root.");
    }
    return lines.join("\n");
  }

  /** The title row: optional "⚠" (orphan) and "?" (question) marks, then the cut title. */
  function drawTitle(body, title, kind, status, orphan, y) {
    var x = PAD_X;
    var right = CARD_W - PAD_X;
    if (orphan) x = drawMark(body, "warn", "⚠", x, y);
    if (kind === "question") x = drawMark(body, "qmark", "?", x, y);
    var fitted = fitText(title, FONTS.title, right - x);
    appendText(body, "title", FONTS.title, x, y, fitted.text);
    if (status === "rejected") {
      body.append("line").attr("class", "strike")
        .attr("x1", x - 1).attr("x2", x + fitted.width + 1).attr("y1", y).attr("y2", y);
    }
  }

  function drawMark(body, cls, mark, x, y) {
    appendText(body, cls, FONTS.title, x, y, mark);
    return x + textWidth(mark, FONTS.title) + 5;
  }

  /** The second row: the summary, with "notes: n" right-aligned when the notes level shows it. */
  function drawSecondRow(body, summary, notes, y) {
    var right = CARD_W - PAD_X;
    if (notes > 0) {
      var label = "notes: " + notes;
      appendText(body, "notes", FONTS.notes, right, y, label).attr("text-anchor", "end");
      right -= textWidth(label, FONTS.notes) + 8;
    }
    if (summary) {
      appendText(body, "summary", FONTS.summary, PAD_X, y, fitText(summary, FONTS.summary, right - PAD_X).text);
    }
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
    dom.nodes.selectAll("g.node")
      .classed("selected", function (d) { return d.data === state.selected; })
      .classed("changed", function (d) { return (state.changedUntil.get(d.data) || 0) > now; })
      .attr("aria-selected", function (d) { return d.data === state.selected ? "true" : "false"; });
  }

  // ---- zoom ----

  function setupZoom() {
    zoom = d3.zoom().scaleExtent(SCALE_EXTENT).on("zoom", onZoom);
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
  }

  // No transition: repeated clicks must compound exactly (1.4 per click).
  function zoomBy(factor) {
    dom.svg.call(zoom.scaleBy, factor);
  }

  /** Fit the visible nodes into the map with FIT_PADDING px around them, at scale <= FIT_MAX_SCALE. */
  function zoomFit() {
    if (!state.layout.length) return;
    var svgNode = dom.svg.node();
    var width = svgNode.clientWidth;
    var height = svgNode.clientHeight;
    if (!width || !height) return;
    var x0 = Infinity;
    var x1 = -Infinity;
    var y0 = Infinity;
    var y1 = -Infinity;
    state.layout.forEach(function (d) {
      x0 = Math.min(x0, d.y);
      x1 = Math.max(x1, d.y + CARD_W + FOLD_R + (isFolded(d.data) ? 24 : 0));
      y0 = Math.min(y0, d.x - CARD_H_TALL / 2);
      y1 = Math.max(y1, d.x + CARD_H_TALL / 2);
    });
    var k = Math.min((width - 2 * FIT_PADDING) / (x1 - x0), (height - 2 * FIT_PADDING) / (y1 - y0), FIT_MAX_SCALE);
    k = Math.max(SCALE_EXTENT[0], k);
    var transform = d3.zoomIdentity
      .translate(width / 2 - k * (x0 + x1) / 2, height / 2 - k * (y0 + y1) / 2)
      .scale(k);
    dom.svg.call(zoom.transform, transform);
  }

  // ---- fold ----

  function toggleFold(id) {
    if (state.folded.has(id)) state.folded.delete(id);
    else state.folded.add(id);
    render(); // no refit: the view stays where the user put it
  }

  // ---- selection ----

  function select(id) {
    state.selected = id;
    applyNodeClasses();
    // The editor panel (#editor) follows the selection from here.
  }

  // ---- banner ----

  /** Set (text) or clear (null) the message of one banner kind; the highest-priority one shows. */
  function setBanner(kind, text, detail) {
    if (text) banners[kind] = { text: text, detail: detail || "" };
    else delete banners[kind];
    var shown = BANNER_ORDER.filter(function (k) { return banners[k]; })[0];
    if (!shown) {
      dom.banner.attr("hidden", "").attr("data-kind", null).attr("title", null).text("");
      return;
    }
    dom.banner.attr("hidden", null).attr("data-kind", shown)
      .attr("title", banners[shown].detail || null).text(banners[shown].text);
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
    var result = null;
    try {
      result = await state.store.list();
    } catch (e) {
      var reason = e && e.status ? ": " + e.message : " (is it still running?)";
      setBanner("error", "Can’t reach the ideamap server" + reason + ". Retrying…");
    }
    try {
      if (result) applyList(result);
    } finally {
      setTimeout(poll, POLL_MS);
    }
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
    var redraw = !state.loaded || changed.length > 0 || removed > 0;

    state.nodes = nodes;
    state.byId = next;
    state.loaded = true;
    dom.slug.text(state.store.slug || "");
    document.title = state.store.slug ? state.store.slug + " · ideamap" : "ideamap";

    if (redraw) {
      state.tree = Model.buildTree(nodes);
      state.orphans = new Set(state.tree.orphans);
      state.folded.forEach(function (id) { if (!next.has(id)) state.folded.delete(id); });
      if (state.selected !== null && !next.has(state.selected)) state.selected = null;
      markChanged(changed);
      render();
      replayChangedGlow(changed);
    }
    if (!state.fitted && state.layout.length) {
      zoomFit();
      state.fitted = true;
    }
    setBanner("error", state.tree.root === null ? NO_ROOT_MESSAGE : null);
    showSkipped(result.warnings);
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

  // ---- debug handle (used by browser checks) ----

  function exposeDebugHandle() {
    window.__ideamap = {
      mode: state.store.mode,
      nodes: function () { return state.nodes; },
      get selected() { return state.selected; },
      set selected(id) { select(id); },
      forceDownload: false
    };
  }

  // ---- start ----

  function start() {
    state.store = window.IdeamapStore.createServerStore("");
    buildLayout();
    fontFamily = window.getComputedStyle(dom.svg.node()).fontFamily || fontFamily;
    setupZoom();
    exposeDebugHandle();
    poll();
  }

  start();
}());
