/* ideamap model: pure browser-side logic, no DOM and no network.
 *
 * A mirror of skills/ideamap/app/ideamap_lib/nodes.py (build_tree, descendants,
 * slugify_unique, clean_value, now_iso), needed because the standalone (shared-file)
 * mode has no server. Keep both sides in step: tests/js/model.test.js and
 * tests/test_nodes.py pin the same cases. missingSections mirrors card.py's missing_sections
 * (both are held to tests/fixtures/sections_cases.json). The start-command helpers quote the
 * project path for the "Open in new terminal" / "Copy start command" actions.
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

  /* -- starting Claude on a branch (the "Open in new terminal" and "Copy start command" actions) -- */

  var ID_RE = /^[a-z0-9-]+$/;
  var NAME_MAX = 64;
  var CONTROL_RE = /[\x00-\x1f\x7f]/;

  /** The first prompt of a new session on idea `id` of brainstorm `slug`; null unless both are slugs. */
  function starterPrompt(slug, id) {
    var ok = [slug, id].every(function (s) { return typeof s === "string" && s.length <= NAME_MAX && ID_RE.test(s); });
    if (!ok) return null;
    return "Continue the idea map brainstorms/" + slug + " on branch " + id +
      ": use the ideamap skill's context command and pick up from its State of play.";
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
    slugifyUnique: slugifyUnique,
    cleanValue: cleanValue,
    nowIso: nowIso,
    dataBlockText: dataBlockText,
    pathTo: pathTo,
    sectionsOf: sectionsOf,
    hasTemplateSections: hasTemplateSections,
    missingSections: missingSections,
    incompleteSections: incompleteSections,
    starterPrompt: starterPrompt,
    shellQuote: shellQuote,
    startCommand: startCommand,
    launchLink: launchLink
  };
}));
