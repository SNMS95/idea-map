/* ideamap store: where the nodes live. The UI talks only to a store, never to fetch directly.
 *
 * Every store has the same interface (methods async unless noted):
 *   mode                 "server" (this file) or "standalone" (added later for shared files)
 *   slug                 the brainstorm's name, set once the first list() resolves
 *   list()               -> {nodes, warnings}
 *   update(id, {fields, details, notes}, mtime) -> node
 *                        rejects with an Error carrying {conflict: true, current} when the file
 *                        changed on disk since `mtime` (HTTP 409)
 *   create(parentId, kind, title) -> node
 *   remove(id)           -> string[] (the deleted ids: the node and its descendants)
 *   isDirty()            -> false (sync; only a standalone store holds unsaved changes)
 *
 * Other failures reject with an Error whose `status` is the HTTP status (0 for network errors
 * and timeouts) and whose message is the server's `error` text when it sent one.
 *
 * Works as a plain <script src="store.js"> (window.IdeamapStore) and under Node (module.exports).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.IdeamapStore = factory();
  }
}(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var NODES_PATH = "/api/nodes";
  var TIMEOUT_MS = 10000; // a hung request must not stall polling forever

  function requestError(status, message, extra) {
    var err = new Error(message);
    err.status = status;
    Object.keys(extra || {}).forEach(function (key) { err[key] = extra[key]; });
    return err;
  }

  /** Send one JSON request; resolve with the parsed body of a 2xx answer, reject otherwise. */
  async function request(method, url, body) {
    var controller = typeof AbortController === "function" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, TIMEOUT_MS) : null;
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
        return { nodes: data.nodes, warnings: Array.isArray(data.warnings) ? data.warnings : [] };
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

      isDirty: function () { return false; }
    };
    return store;
  }

  return { createServerStore: createServerStore };
}));
