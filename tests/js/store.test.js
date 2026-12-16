"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const S = require("../../skills/ideamap/app/store.js");

// Replace the global fetch with a recorder that answers from `reply(url, init)`.
function stubFetch(t, reply) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const { status = 200, json = null, text = "" } = reply(url, init);
    return { ok: status >= 200 && status < 300, status, json: async () => json, blob: async () => new Blob([text]) };
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

const NODE = { id: "a", fields: { title: "A" }, details: "", notes: "", mtime: 1.5 };

test("createServerStore has the store interface", () => {
  const store = S.createServerStore();
  assert.equal(store.mode, "server");
  assert.equal(store.slug, null);
  assert.equal(store.isDirty(), false);
  for (const name of ["list", "update", "create", "remove"]) assert.equal(typeof store[name], "function", name);
});

test("list() GETs /api/nodes, sets slug and returns nodes + warnings", async (t) => {
  const calls = stubFetch(t, () => ({ json: { slug: "demo", nodes: [NODE], warnings: ["x.md: bad"] } }));
  const store = S.createServerStore("http://h:1");
  const result = await store.list();
  assert.deepEqual(result, { nodes: [NODE], warnings: ["x.md: bad"], focus: null, project: null, pluginDir: null, pages: null }); // an older server
  assert.equal(store.slug, "demo");
  assert.equal(calls[0].url, "http://h:1/api/nodes");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.cache, "no-store");
});

test("update() PUTs the change with the last-seen mtime", async (t) => {
  const calls = stubFetch(t, () => ({ json: NODE }));
  const saved = await S.createServerStore().update("a", { fields: { status: "chosen" }, details: "d", notes: "n" }, 1.5);
  assert.deepEqual(saved, NODE);
  assert.equal(calls[0].url, "/api/nodes/a");
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.deepEqual(calls[0].body, { fields: { status: "chosen" }, details: "d", notes: "n", mtime: 1.5 });
});

test("update() rejects with {conflict: true, current} on 409", async (t) => {
  stubFetch(t, () => ({ status: 409, json: { error: "changed on disk", current: NODE } }));
  await assert.rejects(S.createServerStore().update("a", { fields: {} }, 1), (err) => {
    assert.equal(err.conflict, true);
    assert.deepEqual(err.current, NODE);
    assert.equal(err.status, 409);
    return true;
  });
});

test("create() POSTs parent, kind and title", async (t) => {
  const calls = stubFetch(t, () => ({ status: 201, json: NODE }));
  assert.deepEqual(await S.createServerStore().create("root", "option", "A"), NODE);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].url, "/api/nodes");
  assert.deepEqual(calls[0].body, { parent: "root", kind: "option", title: "A" });
});

test("remove() DELETEs and returns the deleted ids", async (t) => {
  const calls = stubFetch(t, () => ({ json: { deleted: ["a", "b"] } }));
  assert.deepEqual(await S.createServerStore().remove("a"), ["a", "b"]);
  assert.equal(calls[0].init.method, "DELETE");
  assert.equal(calls[0].url, "/api/nodes/a");
});

test("remove() maps a 200 with a null or odd payload to a store error, not a TypeError", async (t) => {
  let json;
  stubFetch(t, () => ({ json }));
  for (json of [null, {}, { deleted: "a" }, ["a"]]) {
    await assert.rejects(S.createServerStore().remove("a"), (err) => {
      assert.ok(!(err instanceof TypeError), "raw TypeError for " + JSON.stringify(json));
      assert.equal(err.status, 0);
      assert.equal(err.message, "unexpected answer from the server");
      return true;
    });
  }
});

test("errors carry the HTTP status and the server's message", async (t) => {
  stubFetch(t, () => ({ status: 400, json: { error: "bad status" } }));
  await assert.rejects(S.createServerStore().update("a", {}, 1), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.message, "bad status");
    assert.equal(err.conflict, undefined);
    return true;
  });
});

test("server list passes focus and project through; setFocus/clearFocus hit /api/focus with JSON bodies and map errors", async (t) => {
  let reply = { json: { slug: "demo", nodes: [NODE], warnings: [], focus: "a", project: "/p/My Project's" } };
  const calls = stubFetch(t, () => reply);
  const store = S.createServerStore();
  assert.equal(typeof store.setFocus, "function");
  assert.equal(typeof store.clearFocus, "function");
  assert.deepEqual(await store.list(), { nodes: [NODE], warnings: [], focus: "a", project: "/p/My Project's", pluginDir: null, pages: null });
  reply.json.pluginDir = "/opt/idea map's";
  assert.equal((await store.list()).pluginDir, "/opt/idea map's");
  // anything that is not a slug id or a non-empty path is no focus / no project / no plugin folder
  for (const [focus, project] of [[5, 5], ["A B", ""], ["", {}], [null, null], [["a"], ["/p"]], ["a".repeat(65), true]]) {
    reply = { json: { slug: "demo", nodes: [NODE], warnings: [], focus, project, pluginDir: project } };
    const result = await store.list();
    assert.equal(result.focus, null, JSON.stringify(focus));
    assert.equal(result.project, null, JSON.stringify(project));
    assert.equal(result.pluginDir, null, JSON.stringify(project));
  }

  reply = { json: { focus: "a" } };
  assert.equal(await store.setFocus("a"), "a");
  let last = calls[calls.length - 1];
  assert.equal(last.url, "/api/focus");
  assert.equal(last.init.method, "PUT");
  assert.equal(last.init.headers["Content-Type"], "application/json");
  assert.deepEqual(last.body, { id: "a" });

  reply = { json: { focus: null } };
  assert.equal(await store.clearFocus(), null);
  last = calls[calls.length - 1];
  assert.equal(last.url, "/api/focus");
  assert.equal(last.init.method, "DELETE");
  assert.equal(last.body, undefined);

  for (const [status, error] of [[503, "cannot store the focus (state folder unavailable)"], [404, "no such idea: a"],
    [400, "invalid id"], [403, "forbidden: unexpected Origin header"]]) {
    reply = { status, json: { error } };
    for (const call of [() => store.setFocus("a"), () => store.clearFocus()]) {
      await assert.rejects(call(), (err) => {
        assert.equal(err.status, status);
        assert.equal(err.message, error);
        return true;
      });
    }
  }
  for (const odd of [null, {}, { focus: 5 }, ["a"]]) { // a 200 that is not the documented answer
    reply = { json: odd };
    await assert.rejects(store.setFocus("a"), (err) => err.status === 0 && err.message === "unexpected answer from the server");
  }
  reply = { json: { focus: "b" } }; // the server put a different idea in focus: not what was asked
  await assert.rejects(store.setFocus("a"), (err) => err.status === 0);
  reply = { json: { focus: "a" } };
  await assert.rejects(store.clearFocus(), (err) => err.status === 0);
});

test("server list says which ideas have a full page; expand() asks for one", async (t) => {
  let reply = { json: { slug: "demo", nodes: [NODE], warnings: [], pages: { a: "2026-12-16T10:00:00", b: "" } } };
  const calls = stubFetch(t, () => reply);
  const store = S.createServerStore("http://h:1");
  assert.deepEqual((await store.list()).pages, { a: "2026-12-16T10:00:00", b: "" });
  for (const odd of [undefined, null, [], "a", 3, { a: 5 }]) { // not the documented answer: the buttons stay away
    reply = { json: { slug: "demo", nodes: [NODE], pages: odd } };
    assert.equal((await store.list()).pages, null, JSON.stringify(odd));
  }
  assert.equal(store.pageUrl("a"), "http://h:1/page/a");

  reply = { json: { id: "a" } };
  assert.equal(await store.expand("a"), "a");
  const last = calls[calls.length - 1];
  assert.equal(last.url, "http://h:1/api/expand");
  assert.equal(last.init.method, "POST");
  assert.deepEqual(last.body, { id: "a" });
  reply = { status: 503, json: { error: "cannot record the request; tell Claude instead: expand a" } };
  await assert.rejects(store.expand("a"), (err) => err.status === 503 && /expand a/.test(err.message));
  reply = { json: { id: "b" } };
  await assert.rejects(store.expand("a"), (err) => err.status === 0);
});

test("exportFile() fetches the shareable file; a failure carries the server's reason", async (t) => {
  let reply = { text: "<!doctype html>x" };
  const calls = stubFetch(t, () => reply);
  const store = S.createServerStore("http://h:1");
  const blob = await store.exportFile();
  assert.equal(await blob.text(), "<!doctype html>x");
  assert.equal(calls[0].url, "http://h:1/api/export");
  assert.equal(calls[0].init.method, "GET");
  reply = { status: 500, json: { error: "too many to share" } };
  await assert.rejects(store.exportFile(), (err) => err.status === 500 && err.message === "too many to share");
});

const PAGE = { written: "2026-12-16T10:00:00", top: "<!doctype html><main>", body: '<p><a href="/page/b">b</a> <a class="x" href="#s">s</a> <a href="https://e.example/">e</a></p>', bottom: "</main>" };

test("normalizePages: pages of ideas in the file only, each with four texts; none is fine", () => {
  const nodes = [{ id: "root", fields: {}, details: "", notes: "" }];
  assert.deepEqual(S.normalizePages(undefined, nodes), {});
  assert.deepEqual(S.normalizePages({ root: PAGE }, nodes), { root: PAGE });
  for (const bad of [null, [], "x", { nope: PAGE }, { root: "x" }, { root: { ...PAGE, body: 5 } }, { root: { top: "", body: "", bottom: "" } }]) {
    assert.throws(() => S.normalizePages(bad, nodes), Error, JSON.stringify(bad));
  }
});

test("a shared file's pages: listed, opened from memory, kept in what Save writes, dropped with their idea", async () => {
  const nodes = ["root", "a", "b"].map((id) => ({ id, fields: { title: id, parent: id === "root" ? "" : "root" }, details: "", notes: "" }));
  const store = S.createMemoryStore(nodes, "demo", { a: PAGE });
  assert.deepEqual((await store.list()).pages, { a: "2026-12-16T10:00:00" });
  assert.equal(typeof store.expand, "undefined"); // nobody to ask
  assert.equal(store.pageUrl("b"), null);
  const url = store.pageUrl("a");
  assert.match(url, /^blob:/);
  assert.equal(store.pageUrl("a"), url, "one blob per page, however often it is asked for");
  const html = await (await fetch(url)).text();
  // the other ideas' pages are not at /page/... here; a place in this page and a site still work
  assert.equal(html, '<!doctype html><main><p><a>b</a> <a class="x" href="#s">s</a> <a href="https://e.example/">e</a></p></main>');

  assert.deepEqual(store.pages(), { a: PAGE });
  assert.deepEqual(JSON.parse(M.dataBlockText("demo", store.snapshot(), store.pages())).pages, { a: PAGE });
  await store.remove("a");
  assert.deepEqual(store.pages(), {});
  assert.deepEqual((await store.list()).pages, {});
  assert.equal("pages" in JSON.parse(M.dataBlockText("demo", store.snapshot(), store.pages())), false);
  store.replaceAll(nodes); // the idea is back (a restored backup): so is its page
  assert.deepEqual(store.pages(), { a: PAGE });
});

test("memory store has no setFocus/clearFocus and list() has no focus", async () => {
  const store = S.createMemoryStore([{ id: "root", fields: { kind: "topic" }, details: "", notes: "" }], "demo");
  assert.equal(store.setFocus, undefined);
  assert.equal(store.clearFocus, undefined);
  assert.equal("setFocus" in store, false);
  const result = await store.list();
  assert.equal("focus" in result, false);
  assert.equal("project" in result, false);
  assert.equal("pluginDir" in result, false);
});

test("a network failure rejects with status 0", async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
  t.after(() => { globalThis.fetch = original; });
  await assert.rejects(S.createServerStore().list(), (err) => {
    assert.equal(err.status, 0);
    return true;
  });
});

// ---- the memory store (standalone mode: a shared file opened from disk) ----

const M = require("../../skills/ideamap/app/model.js");

function mk(id, parent = "root", created = "2026-01-01T00:00:00", extra = {}) {
  return { id, fields: Object.assign({ title: id, parent, created }, extra), details: "", notes: "" };
}
const rootNode = () => mk("root", "", "2026-01-01T00:00:00", { kind: "topic" });

// root -> q (question) -> a, b ; root -> c
function sample() {
  return [
    rootNode(),
    mk("q", "root", "2026-01-01T00:00:01", { kind: "question", status: "open" }),
    mk("a", "q", "2026-01-01T00:00:02", { kind: "option", status: "open" }),
    mk("b", "q", "2026-01-01T00:00:03", { kind: "option", status: "open" }),
    mk("c", "root", "2026-01-01T00:00:04", { kind: "option", status: "open" }),
  ];
}

function memory(nodes = sample(), slug = "demo") {
  return S.createMemoryStore(nodes, slug);
}

test("createMemoryStore has the store interface and starts clean", () => {
  const store = memory();
  assert.equal(store.mode, "standalone");
  assert.equal(store.slug, "demo");
  assert.equal(store.isDirty(), false);
  for (const name of ["list", "update", "create", "remove", "isDirty", "markClean", "onChange"]) {
    assert.equal(typeof store[name], "function", name);
  }
});

test("memory list() returns {nodes, warnings: []} with every node", async () => {
  const result = await memory().list();
  assert.deepEqual(Object.keys(result).sort(), ["nodes", "pages", "warnings"]);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.pages, {});
  assert.deepEqual(result.nodes.map((n) => n.id), ["root", "q", "a", "b", "c"]);
  const q = result.nodes[1];
  assert.deepEqual(q.fields, sample()[1].fields);
  assert.equal(q.details, "");
  assert.equal(q.notes, "");
});

test("memory list() hands out copies: changing them does not change the store", async () => {
  const input = sample();
  const store = memory(input);
  input[1].fields.title = "changed in the caller"; // the constructor copied too
  const first = await store.list();
  first.nodes[1].fields.title = "mutated";
  first.nodes[1].details = "mutated";
  first.nodes.push(mk("x"));
  const second = await store.list();
  assert.equal(second.nodes[1].fields.title, "q");
  assert.equal(second.nodes[1].details, "");
  assert.equal(second.nodes.length, 5);
  assert.equal(store.isDirty(), false);
});

test("memory create() yields new-idea then new-idea-2 with the server's fields", async () => {
  const store = memory();
  const first = await store.create("q", "option", "New idea");
  const second = await store.create("q", "question", "New idea");
  assert.equal(first.id, "new-idea");
  assert.equal(second.id, "new-idea-2");
  assert.deepEqual(Object.keys(first.fields), ["title", "parent", "kind", "status", "summary", "created"]);
  assert.equal(first.fields.title, "New idea");
  assert.equal(first.fields.parent, "q");
  assert.equal(first.fields.kind, "option");
  assert.equal(second.fields.kind, "question");
  assert.equal(first.fields.status, "open");
  assert.equal(first.fields.summary, "");
  assert.match(first.fields.created, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  assert.equal(first.details, "");
  assert.equal(first.notes, "");
  const ids = (await store.list()).nodes.map((n) => n.id);
  assert.deepEqual(ids.slice(-2), ["new-idea", "new-idea-2"]);
});

test("memory create() cleans the title and falls back to New idea", async () => {
  const store = memory();
  const node = await store.create("root", "option", "  two\nlines ");
  assert.equal(node.fields.title, "two lines");
  assert.equal(node.id, "two-lines");
  const blank = await store.create("root", "option", " \n ");
  assert.equal(blank.fields.title, "New idea");
});

test("memory create() refuses an unknown parent or kind, without a change", async () => {
  const store = memory();
  let calls = 0;
  store.onChange(() => { calls++; });
  await assert.rejects(store.create("nope", "option", "X"), (err) => err.status === 404);
  await assert.rejects(store.create("root", "topic", "X"), (err) => err.status === 400);
  await assert.rejects(store.create("root", "option", 5), (err) => err.status === 400);
  assert.equal(calls, 0);
  assert.equal(store.isDirty(), false);
});

test("memory update() cleans a title with a newline and ignores a parent change", async () => {
  const store = memory();
  const saved = await store.update("a", {
    fields: { title: "line one\nline two ", parent: "c", status: "chosen" },
    details: "d",
    notes: "n"
  }, 12345);
  assert.equal(saved.id, "a");
  assert.equal(saved.fields.title, "line one line two");
  assert.equal(saved.fields.parent, "q");
  assert.equal(saved.fields.status, "chosen");
  assert.equal(saved.details, "d");
  assert.equal(saved.notes, "n");
  const listed = (await store.list()).nodes.find((n) => n.id === "a");
  assert.deepEqual(listed, saved);
});

test("memory update() merges fields: unknown keys and their order survive", async () => {
  const store = memory([rootNode(), mk("a", "root", "2026-01-01T00:00:00", { zeta: "z", kind: "option", status: "odd" })]);
  const saved = await store.update("a", { fields: { title: "A", newkey: "v" } }, 0);
  assert.deepEqual(Object.keys(saved.fields), ["title", "parent", "created", "zeta", "kind", "status", "newkey"]);
  assert.equal(saved.fields.zeta, "z");
  assert.equal(saved.fields.status, "odd", "an unchanged hand-written status stays");
  assert.equal(saved.details, "", "a missing details keeps the stored one");
});

test("memory update() never reports a conflict, whatever the mtime", async () => {
  const store = memory();
  const one = await store.update("a", { fields: { title: "1" } }, -1);
  const two = await store.update("a", { fields: { title: "2" } }, one.mtime - 99);
  assert.equal(two.fields.title, "2");
  assert.notEqual(two.mtime, one.mtime, "a changed node gets a new mtime (the UI's change detection)");
});

test("memory update() stores details and notes as a reload would read them", async () => {
  const store = memory();
  const saved = await store.update("a", { details: "\n\nline\r\nnext\r\n\n", notes: "\nnote\rtwo\n" }, 0);
  assert.equal(saved.details, "line\nnext");
  assert.equal(saved.notes, "note\ntwo");
});

test("memory update() refuses what would not survive a save and import", async () => {
  const store = memory();
  let calls = 0;
  store.onChange(() => { calls++; });
  const bad = [
    { details: "intro\n## Notes\nmore" },
    { fields: { status: "maybe" } },
    { fields: { "bad:key": "v" } },
    { fields: { " pad": "v" } },
    { fields: { title: 5 } },
    { details: 5 },
    { fields: "nope" }
  ];
  for (const change of bad) {
    await assert.rejects(store.update("a", change, 0), (err) => {
      assert.equal(err.status, 400, JSON.stringify(change));
      assert.ok(!err.conflict);
      return true;
    });
  }
  await assert.rejects(store.update("missing", { fields: {} }, 0), (err) => err.status === 404);
  assert.equal(calls, 0);
  assert.equal(store.isDirty(), false);
  assert.equal((await store.list()).nodes.find((n) => n.id === "a").details, "");
});

test("memory update() skips an 'id' field and treats __proto__ as a plain key", async () => {
  const store = memory();
  const fields = JSON.parse('{"id": "other", "__proto__": "x", "title": "T"}');
  const saved = await store.update("a", { fields }, 0);
  assert.equal(saved.id, "a");
  assert.ok(!Object.prototype.hasOwnProperty.call(saved.fields, "id"));
  assert.equal(Object.getOwnPropertyDescriptor(saved.fields, "__proto__").value, "x");
  assert.equal(Object.getPrototypeOf(saved.fields), Object.prototype);
});

test("memory remove() of a question returns itself and its children", async () => {
  const store = memory();
  assert.deepEqual(await store.remove("q"), ["q", "a", "b"]);
  assert.deepEqual((await store.list()).nodes.map((n) => n.id), ["root", "c"]);
});

test("memory remove() rejects for the root and for an unknown id", async () => {
  const store = memory();
  await assert.rejects(store.remove("root"), (err) => err.status === 400);
  await assert.rejects(store.remove("nope"), (err) => err.status === 404);
  assert.equal((await store.list()).nodes.length, 5);
  assert.equal(store.isDirty(), false);
});

test("memory remove() inside a parent cycle terminates", async () => {
  const store = memory([
    rootNode(),
    mk("x", "y", "2026-01-01T00:00:01"),
    mk("y", "x", "2026-01-01T00:00:02"),
    mk("z", "y", "2026-01-01T00:00:03"),
  ]);
  const removed = await store.remove("y");
  assert.deepEqual(removed.slice().sort(), ["y", "z"]);
  assert.deepEqual((await store.list()).nodes.map((n) => n.id), ["root", "x"]);
});

test("memory remove() works for ids like constructor", async () => {
  const store = memory([rootNode(), mk("constructor"), mk("kid", "constructor")]);
  assert.deepEqual(await store.remove("constructor"), ["constructor", "kid"]);
});

test("isDirty() is false, true after an update, false after markClean()", async () => {
  const store = memory();
  assert.equal(store.isDirty(), false);
  await store.update("a", { fields: { title: "x" } }, 0);
  assert.equal(store.isDirty(), true);
  store.markClean();
  assert.equal(store.isDirty(), false);
  await store.create("root", "option", "y");
  assert.equal(store.isDirty(), true);
  store.markClean();
  await store.remove("c");
  assert.equal(store.isDirty(), true);
});

test("markClean(version) leaves the store dirty when it changed after that version", async () => {
  const store = memory();
  await store.update("a", { fields: { title: "x" } }, 0);
  const version = store.version();
  await store.update("a", { fields: { title: "y" } }, 0);
  store.markClean(version);
  assert.equal(store.isDirty(), true, "the second edit is not in what was saved");
  store.markClean(store.version());
  assert.equal(store.isDirty(), false);
});

test("onChange fires once per mutation, and a throwing listener breaks nothing", async () => {
  const store = memory();
  const seen = [];
  store.onChange(() => { throw new Error("listener bug"); });
  const off = store.onChange(() => seen.push(store.isDirty()));
  await store.update("a", { fields: { title: "x" } }, 0);
  assert.equal(seen.length, 1);
  await store.create("root", "option", "y");
  assert.equal(seen.length, 2);
  await store.remove("y");
  assert.equal(seen.length, 3);
  store.replaceAll(sample());
  assert.equal(seen.length, 4);
  await store.list();
  store.markClean();
  assert.equal(seen.length, 4, "reads and markClean are not mutations");
  assert.deepEqual(seen, [true, true, true, true], "listeners run after the change is applied");
  off();
  await store.update("a", { fields: { title: "z" } }, 0);
  assert.equal(seen.length, 4);
});

test("replaceAll() swaps every node, keeps the mtime of unchanged ones and marks dirty", async () => {
  const store = memory();
  const before = (await store.list()).nodes;
  const next = sample();
  next[2].fields.title = "A restored";
  next.splice(4, 1); // c removed
  store.replaceAll(next);
  const after = (await store.list()).nodes;
  assert.deepEqual(after.map((n) => n.id), ["root", "q", "a", "b"]);
  assert.equal(after[0].mtime, before[0].mtime);
  assert.notEqual(after[2].mtime, before[2].mtime);
  assert.equal(after[2].fields.title, "A restored");
  assert.equal(store.isDirty(), true);
  next[0].fields.title = "caller mutation";
  assert.equal((await store.list()).nodes[0].fields.title, "root");
});

test("snapshot() is a synchronous copy of the nodes", () => {
  const store = memory();
  const snap = store.snapshot();
  assert.equal(snap.length, 5);
  snap[0].fields.title = "mutated";
  assert.equal(store.snapshot()[0].fields.title, "root");
});

test("normalizeNodes() accepts exported nodes and fills in missing parts", () => {
  const nodes = S.normalizeNodes([{ id: "root" }, { id: "a", fields: { title: "A" }, details: "d", notes: "n", mtime: 3 }]);
  assert.deepEqual(nodes, [
    { id: "root", fields: {}, details: "", notes: "" },
    { id: "a", fields: { title: "A" }, details: "d", notes: "n" }
  ]);
});

test("normalizeNodes() throws on anything an import would refuse", () => {
  const bad = [
    null, {}, "x", [], [{ id: "a" }],
    [{ id: "root" }, null],
    [{ id: "root" }, { id: "Bad" }],
    [{ id: "root" }, { id: "root" }],
    [{ id: "root", fields: [] }],
    [{ id: "root", fields: { t: 1 } }],
    [{ id: "root", fields: { "a:b": "x" } }],
    [{ id: "root", details: 1 }],
    [{ id: "root", notes: null }]
  ];
  for (const nodes of bad) {
    assert.throws(() => S.normalizeNodes(nodes), Error, JSON.stringify(nodes));
  }
});

test("backupKey() is ideamap:<slug>:<djb2 hex of the data block text>", () => {
  assert.equal(S.djb2(""), "1505");
  assert.equal(S.djb2("a"), "2b606");
  assert.equal(S.backupKey("demo", "a"), "ideamap:demo:2b606");
  const big = "x".repeat(10000);
  assert.match(S.djb2(big), /^[0-9a-f]{1,8}$/);
  assert.notEqual(S.djb2('{"a":1}'), S.djb2('{"a":2}'));
});

test("the memory store's nodes round-trip through dataBlockText", async () => {
  const store = memory();
  await store.update("a", { details: "</script><!-- <script> $&" }, 0);
  const text = M.dataBlockText("demo", (await store.list()).nodes);
  assert.ok(!text.includes("<"));
  const back = JSON.parse(text);
  assert.equal(back.nodes.find((n) => n.id === "a").details, "</script><!-- <script> $&");
  const reopened = S.createMemoryStore(S.normalizeNodes(back.nodes), back.slug);
  assert.deepEqual((await reopened.list()).nodes.map((n) => n.details), (await store.list()).nodes.map((n) => n.details));
});

// ---- backups while a restore offer is pending: the backup book ----

// A localStorage stand-in with the adapter shape the UI passes (never throws).
function fakeStorage({ failSet = false } = {}) {
  const map = new Map();
  return {
    map,
    failSet,
    failNext: 0, // fail only the next n writes
    get: (k) => (map.has(k) ? map.get(k) : null),
    set(k, v) {
      if (this.failSet) return false;
      if (this.failNext > 0) { this.failNext--; return false; }
      map.set(k, v);
      return true;
    },
    remove: (k) => { map.delete(k); },
    keys: () => Array.from(map.keys())
  };
}

const BASE = "ideamap:demo:abc";
const titled = (title) => { const n = sample(); n[1].fields.title = title; return n; };

function book(storage, current, opts = {}) {
  let t = opts.t || 1000;
  let ids = 0;
  return S.createBackupBook({
    storage, base: BASE, slug: "demo", embedded: sample(),
    current: () => current.value,
    now: () => ++t,
    newKey: (base) => base + ":s" + (++ids)
  });
}

test("backupText/parseBackup round-trip with a saved time; old backups without one still load", () => {
  const text = S.backupText("demo", sample(), 1234);
  const back = S.parseBackup(text, "demo");
  assert.equal(back.saved, 1234);
  assert.deepEqual(back.nodes.map((n) => n.id), ["root", "q", "a", "b", "c"]);
  const legacy = M.dataBlockText("demo", sample()); // what the first version of the backup stored
  assert.equal(S.parseBackup(legacy, "demo").saved, null);
  assert.throws(() => S.parseBackup(text, "other"));
  assert.throws(() => S.parseBackup("{bad", "demo"));
  assert.throws(() => S.parseBackup(JSON.stringify({ format: 1, slug: "demo", nodes: [{ id: "Bad" }] }), "demo"));
});

test("isBackupKey matches the base key and its ':' siblings only", () => {
  assert.ok(S.isBackupKey(BASE, BASE));
  assert.ok(S.isBackupKey(BASE + ":s1", BASE));
  assert.ok(!S.isBackupKey(BASE + "0", BASE));
  assert.ok(!S.isBackupKey("ideamap:demo:abd", BASE));
});

test("load(): offers every usable copy newest first, drops copies equal to the file, ignores bad ones", () => {
  const st = fakeStorage();
  st.set(BASE, M.dataBlockText("demo", titled("legacy, no time")));
  st.set(BASE + ":x", S.backupText("demo", titled("newest"), 5000));
  st.set(BASE + ":y", S.backupText("demo", titled("middle"), 3000));
  st.set(BASE + ":same", S.backupText("demo", sample(), 4000));
  st.set(BASE + ":bad", "{bad json");
  st.set(BASE + ":invalid", JSON.stringify({ format: 1, slug: "demo", nodes: [{ id: "Bad" }] }));
  st.set("ideamap:demo:other", S.backupText("demo", titled("another file"), 9000));
  const b = book(st, { value: null });
  const result = b.load();
  assert.deepEqual(b.offers().map((o) => o.key), [BASE + ":x", BASE + ":y", BASE]);
  assert.deepEqual(b.offers().map((o) => o.saved), [5000, 3000, null]);
  assert.equal(b.offers()[0].nodes[1].fields.title, "newest");
  assert.deepEqual(result.ignored.map((i) => i.key).sort(), [BASE + ":bad", BASE + ":invalid"]);
  assert.ok(!st.map.has(BASE + ":same"), "a copy the file already holds is removed");
  assert.ok(st.map.has(BASE + ":bad") && st.map.has(BASE + ":invalid"), "unusable copies are left alone");
  assert.ok(st.map.has("ideamap:demo:other"));
});

test("with no offer, writes go to the base key and nothing unsaved removes it", () => {
  const st = fakeStorage();
  const cur = { value: titled("edit") };
  const b = book(st, cur);
  b.load();
  assert.equal(b.write(), true);
  assert.equal(b.ownKey(), BASE);
  assert.equal(S.parseBackup(st.get(BASE), "demo").nodes[1].fields.title, "edit");
  cur.value = null;
  b.write();
  assert.equal(st.get(BASE), null);
  assert.deepEqual(st.keys(), []);
});

test("edits while an offer is pending go to a session key and never touch the offered copy", () => {
  const st = fakeStorage();
  const offered = S.backupText("demo", titled("kept"), 500);
  st.set(BASE, offered);
  const cur = { value: titled("session edit") };
  const b = book(st, cur);
  b.load();
  assert.equal(b.offers().length, 1);
  assert.equal(b.write(), true);
  assert.equal(b.ownKey(), BASE + ":s1");
  assert.equal(st.get(BASE), offered, "the offered copy is untouched");
  assert.equal(S.parseBackup(st.get(BASE + ":s1"), "demo").nodes[1].fields.title, "session edit");
  b.write(); // later writes stay on the same session key
  assert.deepEqual(st.keys().sort(), [BASE, BASE + ":s1"]);

  // the next visit, still unanswered: both copies are offered, the session's (newer) first
  const cur2 = { value: titled("third visit") };
  const b2 = book(st, cur2, { t: 9000 });
  b2.load();
  assert.deepEqual(b2.offers().map((o) => o.key), [BASE + ":s1", BASE]);
  b2.write();
  assert.equal(st.keys().length, 3, "nothing was overwritten: three copies");
});

test("discarding every offer returns to the single base key with no leftovers", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("kept"), 500));
  st.set(BASE + ":old", S.backupText("demo", titled("older"), 400));
  const cur = { value: titled("session edit") };
  const b = book(st, cur);
  b.load();
  b.write();
  assert.equal(b.ownKey(), BASE + ":s1");
  b.discard(BASE);
  assert.equal(b.offers().length, 1);
  assert.equal(b.ownKey(), BASE + ":s1", "still an offer left: stay on the session key");
  b.discard(BASE + ":old");
  assert.equal(b.offers().length, 0);
  assert.equal(b.ownKey(), BASE);
  assert.deepEqual(st.keys(), [BASE]);
  assert.equal(S.parseBackup(st.get(BASE), "demo").nodes[1].fields.title, "session edit");
});

test("discard with nothing unsaved leaves no key at all", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("kept"), 500));
  const b = book(st, { value: null });
  b.load();
  b.discard(BASE);
  assert.deepEqual(st.keys(), []);
  assert.equal(b.ownKey(), BASE);
});

test("restore: the restored copy moves into the session's own key, the other offer stays recoverable", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("older"), 400));
  st.set(BASE + ":s9", S.backupText("demo", titled("newer"), 800));
  const cur = { value: null };
  const b = book(st, cur);
  b.load();
  const begun = b.beginRestore(BASE + ":s9");
  assert.equal(begun.ok, true);
  assert.equal(begun.preserved, null, "nothing unsaved: nothing to keep");
  const nodes = begun.nodes;
  assert.equal(nodes[1].fields.title, "newer");
  cur.value = nodes; // the UI put them into the store: now unsaved
  b.finishRestore(BASE + ":s9");
  assert.deepEqual(b.offers().map((o) => o.key), [BASE], "the older copy is still offered");
  assert.equal(st.get(BASE + ":s9"), null, "the restored copy now lives under the session's own key");
  const own = b.ownKey();
  assert.notEqual(own, BASE);
  assert.equal(S.parseBackup(st.get(own), "demo").nodes[1].fields.title, "newer");
  assert.equal(S.parseBackup(st.get(BASE), "demo").nodes[1].fields.title, "older");
  b.discard(BASE);
  assert.deepEqual(st.keys(), [BASE]);
  assert.equal(S.parseBackup(st.get(BASE), "demo").nodes[1].fields.title, "newer");
});

test("restore of the base-key copy with no other offer simply keeps writing there", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("kept"), 400));
  const cur = { value: null };
  const b = book(st, cur);
  b.load();
  cur.value = b.beginRestore(BASE).nodes;
  b.finishRestore(BASE);
  assert.equal(b.ownKey(), BASE);
  assert.deepEqual(st.keys(), [BASE]);
  assert.equal(S.parseBackup(st.get(BASE), "demo").nodes[1].fields.title, "kept");
});

test("a failed write keeps the restored copy and reports false", () => {
  const st = fakeStorage();
  st.set(BASE + ":s9", S.backupText("demo", titled("newer"), 800));
  st.set(BASE, S.backupText("demo", titled("older"), 400));
  const cur = { value: null };
  const b = book(st, cur);
  b.load();
  cur.value = b.beginRestore(BASE + ":s9").nodes;
  st.failSet = true;
  assert.equal(b.finishRestore(BASE + ":s9"), false);
  assert.ok(st.map.has(BASE + ":s9"), "not removed: the session's copy could not be written");
  assert.equal(b.write(), false);
});

test("a failed write while moving back to the base key keeps the session key", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("kept"), 500));
  const cur = { value: titled("session edit") };
  const b = book(st, cur);
  b.load();
  b.write();
  st.failSet = true;
  b.discard(BASE);
  assert.equal(b.ownKey(), BASE + ":s1");
  assert.ok(st.map.has(BASE + ":s1"));
});

test("rebase (a save): in place removes only the session's own old key; offers and the download case are kept", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("kept"), 500));
  const cur = { value: titled("session edit") };
  const b = book(st, cur);
  b.load();
  b.write(); // -> BASE:s1
  cur.value = null; // the save made everything clean
  b.rebase("ideamap:demo:new", true);
  assert.equal(b.ownKey(), "ideamap:demo:new");
  assert.deepEqual(st.keys(), [BASE], "the session's copy is in the saved file; the unanswered offer stays");
  assert.equal(b.offers().length, 1);
  // later edits go to the new file's key, which no offer uses
  cur.value = titled("after save");
  b.write();
  assert.ok(st.map.has("ideamap:demo:new"));
  b.discard(BASE);
  assert.deepEqual(st.keys(), ["ideamap:demo:new"]);

  const st2 = fakeStorage();
  const cur2 = { value: titled("x") };
  const b2 = book(st2, cur2);
  b2.load();
  b2.write(); // -> BASE
  cur2.value = null;
  b2.rebase("ideamap:demo:new", false); // a download: the original file's copy stays
  assert.deepEqual(st2.keys(), [BASE]);
});


// ---- Restore never destroys what the page holds: it is kept as an offered copy first ----

// The title of node "q" in every stored copy, by key (what the tests read back from storage).
function titlesIn(st) {
  const out = {};
  for (const [k, v] of st.map) out[k] = S.parseBackup(v, "demo").nodes[1].fields.title;
  return out;
}

test("restore while the page holds other content keeps that content as a new offered copy", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("older"), 400));
  const cur = { value: titled("my session edit") };
  const b = book(st, cur);
  b.load();
  b.write(); // the session's edit -> BASE:s1 (BASE is offered)
  assert.equal(b.wouldPreserve(BASE), true);
  const begun = b.beginRestore(BASE);
  assert.equal(begun.ok, true);
  assert.ok(begun.preserved && begun.preserved !== BASE && begun.preserved !== BASE + ":s1");
  assert.equal(S.parseBackup(st.get(begun.preserved), "demo").nodes[1].fields.title, "my session edit");
  assert.deepEqual(b.offers().map((o) => o.key), [begun.preserved], "the kept copy is offered; the restored one is not");
  assert.equal(st.get(BASE) !== null, true, "the restored copy's key stays until the page's own write worked");
  cur.value = begun.nodes;
  assert.equal(b.finishRestore(BASE), true);
  const titles = titlesIn(st);
  assert.equal(titles[b.ownKey()], "older");
  assert.equal(titles[begun.preserved], "my session edit");
  assert.equal(st.get(BASE), null, "now in the page's own key");
  assert.deepEqual(Object.values(titles).sort(), ["my session edit", "older"]);
});

test("restore with nothing unsaved keeps no extra copy", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("kept"), 400));
  const cur = { value: null };
  const b = book(st, cur);
  b.load();
  assert.equal(b.wouldPreserve(BASE), false);
  const begun = b.beginRestore(BASE);
  assert.equal(begun.preserved, null);
  assert.deepEqual(st.keys(), [BASE]);
});

test("restore when the page already holds exactly that copy keeps no extra copy", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("same"), 400));
  const cur = { value: titled("same") };
  const b = book(st, cur);
  b.load();
  assert.equal(b.wouldPreserve(BASE), false);
  assert.equal(b.beginRestore(BASE).preserved, null);
});

test("restore aborts and changes nothing when the kept copy cannot be written", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("older"), 400));
  const cur = { value: titled("my session edit") };
  const b = book(st, cur);
  b.load();
  b.write();
  const before = new Map(st.map);
  const offersBefore = b.offers().map((o) => o.key);
  const ownBefore = b.ownKey();
  st.failNext = 1;
  const begun = b.beginRestore(BASE);
  assert.equal(begun.ok, false);
  assert.equal(begun.nodes, undefined, "nothing to put into the page");
  assert.deepEqual(new Map(st.map), before, "storage untouched");
  assert.deepEqual(b.offers().map((o) => o.key), offersBefore, "still offered");
  assert.equal(b.ownKey(), ownBefore);
  // and it can be retried once storage works again
  assert.equal(b.beginRestore(BASE).ok, true);
});

test("restore of an unknown key fails without changes", () => {
  const st = fakeStorage();
  const b = book(st, { value: titled("x") });
  b.load();
  assert.equal(b.beginRestore(BASE + ":nope").ok, false);
  assert.deepEqual(st.keys(), []);
});

test("restore OLDER, NEWER, OLDER, NEWER keeps every copy (the reviewer's scenario)", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("OLDER"), 400));
  st.set(BASE + ":x", S.backupText("demo", titled("NEWER"), 800));
  const cur = { value: null }; // the user makes no edits at all
  const b = book(st, cur, { t: 5000 });
  b.load();
  const restore = (title) => {
    const offer = b.offers().find((o) => o.nodes[1].fields.title === title);
    assert.ok(offer, title + " is offered");
    const begun = b.beginRestore(offer.key);
    assert.equal(begun.ok, true);
    cur.value = begun.nodes;
    assert.equal(b.finishRestore(offer.key), true);
    const titles = titlesIn(st);
    assert.equal(titles[b.ownKey()], title, "the page holds " + title);
    const offered = b.offers().map((o) => o.nodes[1].fields.title).sort();
    assert.deepEqual(Object.values(titles).sort(), ["NEWER", "OLDER"], "both copies are stored");
    return offered;
  };
  assert.deepEqual(restore("NEWER"), ["OLDER"]);
  assert.deepEqual(restore("OLDER"), ["NEWER"]);
  assert.deepEqual(restore("NEWER"), ["OLDER"]);
  assert.deepEqual(restore("OLDER"), ["NEWER"]);
  assert.equal(st.keys().length, 2, "no copy piles up either");
});

test("discarding the kept copy leaves the others, then single-key behaviour returns", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("A"), 400));
  st.set(BASE + ":x", S.backupText("demo", titled("B"), 800));
  const cur = { value: titled("mine") };
  const b = book(st, cur, { t: 5000 });
  b.load();
  b.write(); // "mine" -> session key
  const begun = b.beginRestore(BASE + ":x");
  cur.value = begun.nodes;
  b.finishRestore(BASE + ":x");
  assert.deepEqual(b.offers().map((o) => o.nodes[1].fields.title), ["mine", "A"], "newest first");
  b.discard(begun.preserved);
  assert.deepEqual(b.offers().map((o) => o.nodes[1].fields.title), ["A"]);
  assert.deepEqual(Object.values(titlesIn(st)).sort(), ["A", "B"]);
  b.discard(BASE);
  assert.deepEqual(st.keys(), [BASE]);
  assert.equal(titlesIn(st)[BASE], "B");
});

test("the kept copy carries its time and sorts as the newest offer", () => {
  const st = fakeStorage();
  st.set(BASE, S.backupText("demo", titled("old"), 400));
  st.set(BASE + ":x", S.backupText("demo", titled("new"), 800));
  const cur = { value: titled("mine") };
  const b = book(st, cur, { t: 5000 });
  b.load();
  const begun = b.beginRestore(BASE);
  const kept = b.offers()[0];
  assert.equal(kept.key, begun.preserved);
  assert.ok(kept.saved > 800);
  assert.equal(S.parseBackup(st.get(kept.key), "demo").saved, kept.saved);
});
