/* ideamap store: where the nodes live. The UI talks only to a store, never to fetch directly.
 *
 * Every store has the same interface (methods async unless noted):
 *   mode                 "server" (the folder, through `ideamap.py serve`) or "standalone" (a shared
 *                        file opened from disk: the nodes live in memory until the user saves the file)
 *   slug                 the brainstorm's name (a server store sets it once the first list() resolves)
 *   list()               -> {nodes, warnings}
 *   update(id, {fields, details, notes}, mtime) -> node
 *                        rejects with an Error carrying {conflict: true, current} when the file
 *                        changed on disk since `mtime` (HTTP 409; a memory store never does)
 *   create(parentId, kind, title) -> node
 *   remove(id)           -> string[] (the deleted ids: the node and its descendants)
 *   isDirty()            -> whether there are changes not saved anywhere yet (sync; always false
 *                        for the server store, which writes every change to disk)
 * The server store also has (the memory store lacks them, except for pages: their absence hides the controls):
 *   list()               -> also {focus: id|null, project: path|null, pluginDir: path|null, pages: {id: time}|null}
 *                        (null from an older server; pluginDir is the plugin this app belongs to, for
 *                        `claude --plugin-dir`; pages has the ideas with a write-up and when each was written,
 *                        "" when the file does not say)
 *   setFocus(id)         -> id     PUT /api/focus: the idea Claude should work on next
 *   clearFocus()         -> null   DELETE /api/focus
 *   pageUrl(id)          (sync) the address of an idea's full page, for a new tab
 *   expand(id)           -> id     POST /api/expand: ask Claude for a write-up of the idea
 *   exportFile()         -> Blob   GET /api/export: the map as one HTML file to share
 * A memory store has the pages the file came with: list() gives the same `pages`, pageUrl(id) a blob: address
 * (null for an idea without one).
 *
 * Other failures reject with an Error whose `status` is the HTTP status (0 for network errors
 * and timeouts) and whose message is the server's `error` text when it sent one. The memory
 * store uses the same statuses for the same refusals (400 bad change, 404 no such idea).
 *
 * Works as a plain <script src="store.js"> after model.js (window.IdeamapStore) and under Node
 * (module.exports).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./model.js"));
  } else {
    root.IdeamapStore = factory(root.IdeamapModel);
  }
}(typeof self !== "undefined" ? self : this, function (Model) {
  "use strict";

  var NODES_PATH = "/api/nodes";
  var FOCUS_PATH = "/api/focus";
  var EXPAND_PATH = "/api/expand";
  var EXPORT_PATH = "/api/export";
  var PAGE_PATH = "/page/";
  var FOCUS_ID_RE = /^[a-z0-9-]{1,64}$/;
  var TIMEOUT_MS = 10000; // a hung request must not stall polling forever
  var EXPORT_TIMEOUT_MS = 60000;

  function requestError(status, message, extra) {
    var err = new Error(message);
    err.status = status;
    Object.keys(extra || {}).forEach(function (key) { err[key] = extra[key]; });
    return err;
  }

  /** Send one JSON request; resolve with the parsed body of a 2xx answer (`asFile`: with a Blob), reject otherwise. */
  async function request(method, url, body, asFile) {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller
      ? setTimeout(function () { controller.abort(); }, asFile ? EXPORT_TIMEOUT_MS : TIMEOUT_MS) : null;
    var init = { method: method, cache: "no-store", headers: {} };
    if (controller) init.signal = controller.signal;
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    var response;
    var payload;
    try {
      response = await fetch(url, init);
      if (asFile && response.ok) return await response.blob();
      payload = await response.json().catch(function () { return null; });
    } catch (e) {
      var reason = e && e.name === "AbortError" ? "request timed out" : "server unreachable";
      throw requestError(0, reason);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!response.ok) {
      var message = payload && typeof payload.error === "string" ? payload.error : "HTTP " + response.status;
      throw requestError(response.status, message, response.status === 409 && payload && payload.current
        ? { conflict: true, current: payload.current }
        : null);
    }
    return payload;
  }

  /** The `pages` of a node list when it is what the server documents, else null. */
  function pagesOf(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return Object.keys(value).every(function (id) { return typeof value[id] === "string"; }) ? value : null;
  }

  /** The store for `ideamap.py serve`: the folder on disk, through the server's JSON API. */
  function createServerStore(base) {
    var prefix = base || "";
    var store = {
      mode: "server",
      slug: null,

      list: async function () {
        var data = await request("GET", prefix + NODES_PATH);
        if (!data || !Array.isArray(data.nodes)) {
          throw requestError(0, "unexpected answer from the server");
        }
        store.slug = data.slug;
        return {
          nodes: data.nodes,
          warnings: Array.isArray(data.warnings) ? data.warnings : [],
          focus: typeof data.focus === "string" && FOCUS_ID_RE.test(data.focus) ? data.focus : null,
          project: typeof data.project === "string" && data.project !== "" ? data.project : null,
          pluginDir: typeof data.pluginDir === "string" && data.pluginDir !== "" ? data.pluginDir : null,
          pages: pagesOf(data.pages)
        };
      },

      update: function (id, change, mtime) {
        return request("PUT", prefix + NODES_PATH + "/" + encodeURIComponent(id), {
          fields: change.fields,
          details: change.details,
          notes: change.notes,
          mtime: mtime
        });
      },

      create: function (parentId, kind, title) {
        return request("POST", prefix + NODES_PATH, { parent: parentId, kind: kind, title: title });
      },

      remove: async function (id) {
        var data = await request("DELETE", prefix + NODES_PATH + "/" + encodeURIComponent(id));
        if (!data || !Array.isArray(data.deleted)) {
          throw requestError(0, "unexpected answer from the server");
        }
        return data.deleted;
      },

      isDirty: function () { return false; },

      setFocus: async function (id) {
        var data = await request("PUT", prefix + FOCUS_PATH, { id: id });
        if (!data || data.focus !== id) throw requestError(0, "unexpected answer from the server");
        return data.focus;
      },

      clearFocus: async function () {
        var data = await request("DELETE", prefix + FOCUS_PATH);
        if (!data || data.focus !== null) throw requestError(0, "unexpected answer from the server");
        return null;
      },

      pageUrl: function (id) { return prefix + PAGE_PATH + encodeURIComponent(id); },

      expand: async function (id) {
        var data = await request("POST", prefix + EXPAND_PATH, { id: id });
        if (!data || data.id !== id) throw requestError(0, "unexpected answer from the server");
        return data.id;
      },

      exportFile: function () { return request("GET", prefix + EXPORT_PATH, undefined, true); }
    };
    return store;
  }

  /* ===== standalone mode: the memory store ===== */

  // Mirrors of the server's checks (server.py, nodes.py): a change the memory store accepts must
  // survive Save -> `ideamap.py import` -> reload unchanged.
  var ROOT_ID = "root";
  var SLUG_RE = /^[a-z0-9-]+$/;
  var NOTES_HEADING = "## Notes";
  var CREATABLE_KINDS = ["question", "option"];
  var ENUMS = { status: ["open", "chosen", "rejected", "parked"], kind: ["topic", "question", "option"] };
  var NEW_TITLE = "New idea";
  var hasOwn = Object.prototype.hasOwnProperty;

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  // defineProperty, not assignment: a field named "__proto__" is just a field.
  function put(obj, key, value) {
    Object.defineProperty(obj, key, { value: value, enumerable: true, writable: true, configurable: true });
  }

  function validFieldKey(key) {
    return key !== "" && key.indexOf(":") < 0 && Model.cleanValue(key) === key;
  }

  /** Details/notes as a reload of the written file reads them: \n line breaks, no edge blank lines. */
  function storedText(text) {
    return text.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
  }

  function hasNotesHeading(details) {
    return details.replace(/\r\n?/g, "\n").split("\n").indexOf(NOTES_HEADING) >= 0;
  }

  function copyNode(node) {
    var fields = {};
    Object.keys(node.fields).forEach(function (key) { put(fields, key, node.fields[key]); });
    var out = { id: node.id, fields: fields, details: node.details, notes: node.notes };
    if (node.mtime !== undefined) out.mtime = node.mtime;
    return out;
  }

  function sameContent(a, b) {
    return Model.dataBlockText("", [a]) === Model.dataBlockText("", [b]);
  }

  /**
   * Nodes from an exported data block (or a backup) as {id, fields, details, notes}, checked like
   * `ideamap.py import` checks them: a missing fields/details/notes is empty, anything else odd
   * throws an Error saying what.
   */
  function normalizeNodes(raw) {
    if (!Array.isArray(raw)) throw new Error("the nodes must be a list");
    var seen = new Set();
    var nodes = raw.map(function (item) {
      if (!isPlainObject(item)) throw new Error("every node must be an object");
      var id = item.id;
      if (typeof id !== "string" || !SLUG_RE.test(id)) throw new Error("invalid node id " + JSON.stringify(id));
      if (seen.has(id)) throw new Error("duplicate idea id " + id);
      seen.add(id);
      var fieldsIn = hasOwn.call(item, "fields") ? item.fields : {};
      if (!isPlainObject(fieldsIn)) throw new Error(id + ": fields must be an object");
      var fields = {};
      Object.keys(fieldsIn).forEach(function (key) {
        if (!validFieldKey(key)) throw new Error(id + ": invalid field name " + JSON.stringify(key));
        if (typeof fieldsIn[key] !== "string") throw new Error(id + ": field " + key + " must be text");
        put(fields, key, fieldsIn[key]);
      });
      var texts = {};
      ["details", "notes"].forEach(function (name) {
        var value = hasOwn.call(item, name) ? item[name] : "";
        if (typeof value !== "string") throw new Error(id + ": " + name + " must be text");
        texts[name] = value;
      });
      return { id: id, fields: fields, details: texts.details, notes: texts.notes };
    });
    if (!seen.has(ROOT_ID)) throw new Error("no root idea");
    return nodes;
  }

  /**
   * The full pages in an exported data block, {id: {written, top, body, bottom}}, for the ideas in `nodes`; {} when
   * the file has none. Anything else throws an Error saying what, as `ideamap.py import` refuses it.
   */
  function normalizePages(raw, nodes) {
    if (raw === undefined) return {};
    if (!isPlainObject(raw)) throw new Error("the pages must be an object");
    var ids = new Set(nodes.map(function (n) { return n.id; }));
    var pages = {};
    Object.keys(raw).forEach(function (id) {
      if (!ids.has(id)) throw new Error("a page for no such idea: " + JSON.stringify(id));
      if (!isPlainObject(raw[id])) throw new Error(id + ": the page must be an object");
      var page = {};
      ["written", "top", "body", "bottom"].forEach(function (part) {
        if (typeof raw[id][part] !== "string") throw new Error(id + ": the page's " + part + " must be text");
        page[part] = raw[id][part];
      });
      put(pages, id, page);
    });
    return pages;
  }

  /** The document of a shared page. Links to other ideas' pages lead nowhere in a file: they become plain text. */
  function pageHtml(page) {
    return page.top + page.body.replace(/(<a\b[^>]*?) href="\/[^"]*"/gi, "$1") + page.bottom;
  }

  /**
   * `node` with `change` ({fields, details, notes}) applied, as the server's PUT applies it: fields
   * are merged (unknown keys and their order kept), values cleaned to one line, `id` and `parent`
   * left alone, a status/kind only changed to a known value. Throws a 400 Error for a bad change.
   */
  function mergeNode(node, change) {
    change = change || {};
    var fieldsIn = change.fields === undefined ? {} : change.fields;
    if (!isPlainObject(fieldsIn)) throw requestError(400, "fields must be an object");
    var fields = {};
    Object.keys(node.fields).forEach(function (key) { put(fields, key, node.fields[key]); });
    Object.keys(fieldsIn).forEach(function (key) {
      if (key === "id") return; // the id is the file name
      if (!validFieldKey(key)) throw requestError(400, "invalid field name: " + JSON.stringify(key));
      var raw = fieldsIn[key];
      if (typeof raw !== "string") throw requestError(400, "field " + key + " must be a string");
      if (key === "parent") return; // an idea cannot be moved: its parent never changes
      var value = Model.cleanValue(raw);
      var old = hasOwn.call(node.fields, key) ? node.fields[key] : undefined;
      if (hasOwn.call(ENUMS, key) && value !== old && ENUMS[key].indexOf(value) < 0) {
        throw requestError(400, key + " must be one of: " + ENUMS[key].join(", "));
      }
      put(fields, key, value);
    });
    var details = change.details === undefined ? node.details : change.details;
    var notes = change.notes === undefined ? node.notes : change.notes;
    if (typeof details !== "string" || typeof notes !== "string") {
      throw requestError(400, "details and notes must be strings");
    }
    if (hasNotesHeading(details)) {
      // a reload would start the Notes section at that line and swallow the rest of the details
      throw requestError(400, "details must not contain a '" + NOTES_HEADING + "' line; put that text in notes");
    }
    return { id: node.id, fields: fields, details: storedText(details), notes: storedText(notes) };
  }

  /**
   * The store for a shared file: the nodes embedded in the page, held in memory. Changes are kept
   * until the page saves them (isDirty / markClean); `mtime` is a counter that changes whenever a
   * node does, so the UI sees changes the way it does with the server. Never reports a conflict.
   * `initialPages` are the full pages the file came with (normalizePages): they cannot be changed here.
   * Extras beyond the store interface: markClean(version?), version(), onChange(cb) -> unsubscribe,
   * snapshot() (sync copy of the nodes), pages() (the pages of the ideas there are now) and replaceAll(nodes).
   */
  function createMemoryStore(initialNodes, slug, initialPages) {
    var pageUrls = new Map();       // id -> blob: address, made when first asked for
    var nodes = [];                 // in order; each node is private to the store
    var tick = 0;                   // the last mtime handed out
    var changes = 0;                // mutations so far (version())
    var cleanAt = 0;                // the version that was last saved
    var listeners = [];

    function stamp(node) {
      node.mtime = ++tick;
      return node;
    }

    (initialNodes || []).forEach(function (n) {
      nodes.push(stamp(copyNode({ id: n.id, fields: n.fields || {}, details: n.details || "", notes: n.notes || "" })));
    });

    function indexOf(id) {
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i].id === id) return i;
      }
      return -1;
    }

    function currentPages() {
      var pages = {};
      nodes.forEach(function (n) {
        if (initialPages && hasOwn.call(initialPages, n.id)) put(pages, n.id, initialPages[n.id]);
      });
      return pages;
    }

    function changed() {
      changes++;
      listeners.slice().forEach(function (cb) {
        try {
          cb();
        } catch (e) { // a listener's bug must not undo or fail the change it reports
          if (typeof console !== "undefined") console.error(e);
        }
      });
    }

    var store = {
      mode: "standalone",
      slug: slug,

      list: async function () {
        var pages = currentPages();
        Object.keys(pages).forEach(function (id) { put(pages, id, pages[id].written); });
        return { nodes: nodes.map(copyNode), warnings: [], pages: pages };
      },

      pages: currentPages,

      pageUrl: function (id) {
        if (indexOf(id) < 0 || !initialPages || !hasOwn.call(initialPages, id)) return null;
        if (!pageUrls.has(id)) {
          var blob = new Blob([pageHtml(initialPages[id])], { type: "text/html;charset=utf-8" });
          pageUrls.set(id, URL.createObjectURL(blob));
        }
        return pageUrls.get(id);
      },

      update: async function (id, change) { // the mtime argument is ignored: nothing else writes here
        var at = indexOf(id);
        if (at < 0) throw requestError(404, "no such idea: " + id);
        var node = stamp(mergeNode(nodes[at], change));
        nodes[at] = node;
        changed();
        return copyNode(node);
      },

      create: async function (parentId, kind, title) {
        if (CREATABLE_KINDS.indexOf(kind) < 0) throw requestError(400, "kind must be one of: " + CREATABLE_KINDS.join(", "));
        if (typeof parentId !== "string" || typeof title !== "string") {
          throw requestError(400, "parent and title must be strings");
        }
        if (indexOf(parentId) < 0) throw requestError(404, "no such parent idea: " + parentId);
        var fields = {};
        put(fields, "title", Model.cleanValue(title) || NEW_TITLE);
        put(fields, "parent", parentId);
        put(fields, "kind", kind);
        put(fields, "status", "open");
        put(fields, "summary", "");
        put(fields, "created", Model.nowIso());
        var node = stamp({
          id: Model.slugifyUnique(title, nodes.map(function (n) { return n.id; })),
          fields: fields,
          details: "",
          notes: ""
        });
        nodes.push(node);
        changed();
        return copyNode(node);
      },

      remove: async function (id) {
        if (id === ROOT_ID) throw requestError(400, "the root idea cannot be deleted");
        if (indexOf(id) < 0) throw requestError(404, "no such idea: " + id);
        var ids = [id].concat(Model.descendants(Model.buildTree(nodes), id));
        var gone = new Set(ids);
        nodes = nodes.filter(function (n) { return !gone.has(n.id); });
        changed();
        return ids;
      },

      isDirty: function () { return changes !== cleanAt; },

      /** The changes up to `version` (default: all of them) are saved. */
      markClean: function (version) {
        if (version === undefined || version === changes) cleanAt = changes;
      },

      version: function () { return changes; },

      onChange: function (cb) {
        listeners.push(cb);
        return function () {
          var at = listeners.indexOf(cb);
          if (at >= 0) listeners.splice(at, 1);
        };
      },

      snapshot: function () { return nodes.map(copyNode); },

      /** Replace every node (a restored backup); a node whose content is unchanged keeps its mtime. */
      replaceAll: function (next) {
        var old = new Map(nodes.map(function (n) { return [n.id, n]; }));
        nodes = normalizeNodes(next).map(function (n) {
          var before = old.get(n.id);
          if (before && sameContent(before, n)) {
            n.mtime = before.mtime;
            return n;
          }
          return stamp(n);
        });
        changed();
      }
    };
    return store;
  }

  /** djb2 of `text` (its UTF-16 code units) as lowercase hex. */
  function djb2(text) {
    var hash = 5381;
    for (var i = 0; i < text.length; i++) {
      hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
    }
    return hash.toString(16);
  }

  /** The localStorage key for the backup of a shared file whose data block reads `blockText`. */
  function backupKey(slug, blockText) {
    return "ideamap:" + slug + ":" + djb2(blockText);
  }

  /* ===== backups of a shared file (standalone mode) ===== */

  var MAX_BACKUP_CHARS = 16 * 1024 * 1024; // larger than any data block an export can hold

  /** What a backup stores: the data block's shape plus `saved` (ms since 1970). */
  function backupText(slug, nodes, savedMs) {
    return JSON.stringify({
      format: 1,
      slug: slug,
      saved: savedMs,
      nodes: nodes.map(function (n) {
        return { id: n.id, fields: n.fields, details: n.details, notes: n.notes };
      })
    });
  }

  /** -> {nodes, saved: ms|null}; throws for anything that is not a usable backup of `slug`. */
  function parseBackup(text, slug) {
    if (typeof text !== "string" || text.length > MAX_BACKUP_CHARS) throw new Error("too large");
    var data = JSON.parse(text);
    if (!isPlainObject(data) || data.format !== 1 || data.slug !== slug) throw new Error("not a backup of this file");
    var saved = typeof data.saved === "number" && isFinite(data.saved) ? data.saved : null; // older backups have none
    return { nodes: normalizeNodes(data.nodes), saved: saved };
  }

  /** The keys that hold copies for a file: its base key and "<base>:<anything>" siblings. */
  function isBackupKey(key, base) {
    return key === base || (typeof key === "string" && key.indexOf(base + ":") === 0);
  }

  function defaultNewKey(base) {
    return base + ":" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  /**
   * The backups of one shared file. No copy is ever overwritten or dropped silently:
   *  - Every stored copy that differs from the file is an offer (newest first); a copy equal to
   *    the file is removed (the file holds it), an unusable one is left alone and ignored.
   *  - This page writes its own backup to one key: the base key, or, while an offered copy sits
   *    there, a fresh "<base>:<id>" session key, so its edits are backed up while offers wait.
   *  - Discard deletes one offered copy. Restore never destroys anything: beginRestore() first
   *    keeps what the page holds now (when it differs and is unsaved) as a new offered copy, and
   *    gives up with no change at all if that write fails; finishRestore(), once the page shows the
   *    copy, writes it to the page's own key and only then deletes its old key. So only an explicit
   *    Discard, or a save superseding the page's own copy, ever deletes a copy.
   *    When no offer is left, the page's copy moves back to the base key.
   *  - rebase() follows a save: backups go to the saved file's key; `removeOld` (a save confirmed on
   *    disk) deletes the page's own old copy, which the saved file now holds. Offers are kept.
   * `storage` is {get, set -> bool, remove, keys} and must never throw; `current()` -> the nodes
   * to back up, or null when nothing is unsaved.
   */
  function createBackupBook(opts) {
    var storage = opts.storage;
    var slug = opts.slug;
    var base = opts.base;
    var own = base;
    var offers = [];
    var now = opts.now || Date.now;
    var newKey = opts.newKey || defaultNewKey;

    function offered(key) {
      return offers.some(function (o) { return o.key === key; });
    }

    function text(nodes) {
      return backupText(slug, nodes, now());
    }

    function sortOffers() {
      offers.sort(function (a, b) {
        var ta = a.saved === null ? -1 : a.saved;
        var tb = b.saved === null ? -1 : b.saved;
        return tb - ta || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      });
    }

    /** A key for a new copy: not offered, not this page's, not holding anything. Null if none found. */
    function freshKey() {
      for (var tries = 0; tries < 1000; tries++) {
        var candidate = newKey(base);
        if (candidate !== own && !offered(candidate) && storage.get(candidate) === null) return candidate;
      }
      return null;
    }

    function findOffer(key) {
      for (var i = 0; i < offers.length; i++) {
        if (offers[i].key === key) return offers[i];
      }
      return null;
    }

    /** What the page holds now if a restore of `offer` would otherwise lose it, else null. */
    function toPreserve(offer) {
      var nodes = opts.current();
      if (nodes === null) return null; // nothing unsaved: the file (or the last save) holds it
      return Model.dataBlockText(slug, nodes) === Model.dataBlockText(slug, offer.nodes) ? null : nodes;
    }

    /** Back to the base key once nothing is offered any more (unless that write fails). */
    function settle() {
      if (offers.length || own === base) return;
      var nodes = opts.current();
      if (nodes === null) {
        storage.remove(own);
        own = base;
      } else if (storage.set(base, text(nodes))) {
        storage.remove(own);
        own = base;
      }
    }

    var book = {
      load: function () {
        var embedded = Model.dataBlockText(slug, opts.embedded);
        var ignored = [];
        offers = [];
        storage.keys().filter(function (key) { return isBackupKey(key, base); }).forEach(function (key) {
          var copy;
          try {
            copy = parseBackup(storage.get(key), slug);
          } catch (e) {
            ignored.push({ key: key, reason: (e && e.message) || String(e) });
            return;
          }
          if (Model.dataBlockText(slug, copy.nodes) === embedded) storage.remove(key);
          else offers.push({ key: key, saved: copy.saved, nodes: copy.nodes });
        });
        sortOffers();
        return { ignored: ignored };
      },

      offers: function () {
        return offers.map(function (o) { return { key: o.key, saved: o.saved, nodes: o.nodes }; });
      },

      ownKey: function () { return own; },

      /** Back up current() to this page's key (removed when nothing is unsaved). -> false if storage failed. */
      write: function () {
        // an offered copy is never overwritten, and a new session key never lands on a stored copy
        if (offered(own)) {
          var fresh = freshKey();
          if (fresh === null) return false;
          own = fresh;
        }
        var nodes = opts.current();
        if (nodes === null) {
          storage.remove(own);
          return true;
        }
        return storage.set(own, text(nodes));
      },

      discard: function (key) {
        offers = offers.filter(function (o) { return o.key !== key; });
        storage.remove(key);
        settle();
      },

      /** Whether restoring `key` would first keep what the page holds now as an offered copy. */
      wouldPreserve: function (key) {
        var offer = findOffer(key);
        return !!offer && toPreserve(offer) !== null;
      },

      /**
       * Step 1 of a restore: keep what the page holds now (if a restore would lose it) as a new
       * offered copy, then stop offering `key`. -> {ok: true, nodes, preserved: key|null}, or
       * {ok: false} with nothing changed (no such offer, or the kept copy could not be written).
       */
      beginRestore: function (key) {
        var offer = findOffer(key);
        if (!offer) return { ok: false };
        var keep = toPreserve(offer);
        var preserved = null;
        if (keep !== null) {
          preserved = freshKey();
          var saved = now();
          if (preserved === null || !storage.set(preserved, backupText(slug, keep, saved))) return { ok: false };
          offers.push({ key: preserved, saved: saved, nodes: keep });
        }
        offers = offers.filter(function (o) { return o !== offer; });
        sortOffers();
        return { ok: true, nodes: offer.nodes, preserved: preserved };
      },

      /**
       * Step 2, once the page shows the restored copy: write it to the page's own key; only when
       * that worked is the copy's old key deleted. -> whether the write worked.
       */
      finishRestore: function (key) {
        var ok = book.write();
        if (ok && key !== own) storage.remove(key);
        settle();
        return ok;
      },

      rebase: function (newBase, removeOld) {
        var old = own;
        base = newBase;
        own = newBase;
        if (removeOld && old !== own && !offered(old)) storage.remove(old);
        return book.write();
      }
    };
    return book;
  }

  /**
   * The page to save (browser only): a copy of `doc` with #app emptied, anything the app marked
   * data-transient removed and the data block holding `nodes` and `pages`. The block is found through the DOM,
   * never by searching the page text (the scripts mention its tag in comments); a script's text is
   * serialized as it is, so the inlined code stays byte for byte what the export wrote.
   */
  function buildSavedHtml(doc, nodes, slug, pages) {
    var copy = doc.cloneNode(true);
    Array.prototype.forEach.call(copy.querySelectorAll("[data-transient]"), function (el) { el.remove(); });
    var app = copy.getElementById("app");
    if (app) app.textContent = "";
    var block = copy.getElementById("ideamap-data");
    if (!block) throw new Error("the page has no ideamap data block");
    block.textContent = Model.dataBlockText(slug, nodes, pages); // holds no "<": cannot end or hide its tag
    return "<!doctype html>\n" + copy.documentElement.outerHTML;
  }

  return {
    createServerStore: createServerStore,
    createMemoryStore: createMemoryStore,
    normalizeNodes: normalizeNodes,
    normalizePages: normalizePages,
    mergeNode: mergeNode,
    djb2: djb2,
    backupKey: backupKey,
    backupText: backupText,
    parseBackup: parseBackup,
    isBackupKey: isBackupKey,
    createBackupBook: createBackupBook,
    buildSavedHtml: buildSavedHtml
  };
}));
