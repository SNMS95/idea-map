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
    const { status = 200, json = null } = reply(url, init);
    return { ok: status >= 200 && status < 300, status, json: async () => json };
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
  assert.deepEqual(result, { nodes: [NODE], warnings: ["x.md: bad"] });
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
  assert.deepEqual(Object.keys(result).sort(), ["nodes", "warnings"]);
  assert.deepEqual(result.warnings, []);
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
