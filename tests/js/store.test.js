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
