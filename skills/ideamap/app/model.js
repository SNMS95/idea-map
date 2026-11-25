/* ideamap model: pure browser-side logic, no DOM and no network.
 *
 * A mirror of skills/ideamap/app/ideamap_lib/nodes.py (build_tree, descendants,
 * slugify_unique, clean_value, now_iso), needed because the standalone (shared-file)
 * mode has no server. Keep both sides in step: tests/js/model.test.js and
 * tests/test_nodes.py pin the same cases.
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

  /** Zoom scale -> how much of a node the map shows. */
  function detailLevel(k) {
    if (k < 0.7) return "titles";
    if (k < 1.5) return "summary";
    return "notes";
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

  return {
    buildTree: buildTree,
    descendants: descendants,
    detailLevel: detailLevel,
    slugifyUnique: slugifyUnique,
    cleanValue: cleanValue,
    nowIso: nowIso,
    dataBlockText: dataBlockText
  };
}));
