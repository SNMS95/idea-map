"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const M = require("../../skills/ideamap/app/model.js");

// Same shape as tests/test_nodes.py's mk(): a node with title/parent/created fields.
function mk(id, parent = "root", created = "2026-01-01T00:00:00", extra = {}) {
  return { id, fields: Object.assign({ title: id, parent, created }, extra), details: "", notes: "" };
}
const rootNode = () => mk("root", "", "2026-01-01T00:00:00", { kind: "topic" });

function deepFreeze(o) {
  Object.values(o).forEach((v) => { if (v && typeof v === "object") deepFreeze(v); });
  return Object.freeze(o);
}

test("exports the documented API", () => {
  for (const name of ["buildTree", "descendants", "detailLevel", "slugifyUnique", "cleanValue", "nowIso", "dataBlockText"]) {
    assert.equal(typeof M[name], "function", name);
  }
});

test("buildTree orders siblings by created then id", () => {
  const tree = M.buildTree([
    rootNode(),
    mk("b", "root", "2026-01-02T00:00:00"),
    mk("a", "root", "2026-01-02T00:00:00"),
    mk("c", "root", "2026-01-01T00:00:00"),
  ]);
  assert.equal(tree.root, "root");
  assert.deepEqual(tree.children.root, ["c", "a", "b"]);
  assert.deepEqual(tree.children.a, []);
  assert.deepEqual(tree.orphans, []);
});

test("buildTree without a root node returns an empty tree", () => {
  assert.deepEqual(M.buildTree([mk("a", "z")]), { root: null, children: {}, orphans: [] });
  assert.deepEqual(M.buildTree([]), { root: null, children: {}, orphans: [] });
});

test("an orphan with a missing parent goes under root after the regular children", () => {
  const tree = M.buildTree([
    rootNode(),
    mk("x", "root", "2026-03-01T00:00:00"),
    mk("lost", "ghost", "2026-01-01T00:00:00"),
  ]);
  assert.deepEqual(tree.children.root, ["x", "lost"]);
  assert.deepEqual(tree.orphans, ["lost"]);
});

test("an orphan keeps its own children nested", () => {
  const tree = M.buildTree([rootNode(), mk("lost", "ghost"), mk("c", "lost")]);
  assert.deepEqual(tree.orphans, ["lost"]);
  assert.deepEqual(tree.children.root, ["lost"]);
  assert.deepEqual(tree.children.lost, ["c"]);
});

test("an empty parent on a non-root node makes it an orphan", () => {
  const tree = M.buildTree([rootNode(), mk("n", "")]);
  assert.deepEqual(tree.orphans, ["n"]);
  assert.deepEqual(tree.children.root, ["n"]);
});

test("a node without a parent field or without any fields is an orphan", () => {
  const tree = M.buildTree([rootNode(), { id: "bare" }, { id: "nofields", fields: {} }]);
  assert.deepEqual(tree.orphans, ["bare", "nofields"]);
  assert.deepEqual(tree.children.root, ["bare", "nofields"]);
});

test("a two-node cycle terminates and detaches the cycle edge", () => {
  const tree = M.buildTree([rootNode(), mk("a", "b"), mk("b", "a")]);
  assert.deepEqual(tree.orphans, ["a"]);
  assert.deepEqual(tree.children.root, ["a"]);
  assert.deepEqual(tree.children.a, ["b"]);
  assert.deepEqual(tree.children.b, []);
});

test("the cycle breaker is the smallest (created, id)", () => {
  const tree = M.buildTree([
    rootNode(),
    mk("a", "b", "2026-01-02T00:00:00"),
    mk("b", "a", "2026-01-01T00:00:00"),
  ]);
  assert.deepEqual(tree.orphans, ["b"]);
  assert.deepEqual(tree.children.root, ["b"]);
  assert.deepEqual(tree.children.b, ["a"]);
  assert.deepEqual(tree.children.a, []);
});

test("a self-parent is an orphan", () => {
  const tree = M.buildTree([rootNode(), mk("s", "s")]);
  assert.deepEqual(tree.orphans, ["s"]);
  assert.deepEqual(tree.children.root, ["s"]);
  assert.deepEqual(tree.children.s, []);
});

test("the root's own parent field is ignored", () => {
  const tree = M.buildTree([mk("root", "x", "2026-01-01T00:00:00", { kind: "topic" }), mk("x", "root")]);
  assert.deepEqual(tree.children.root, ["x"]);
  assert.deepEqual(tree.children.x, []);
  assert.deepEqual(tree.orphans, []);
});

test("every non-root node has exactly one parent edge", () => {
  const nodes = [
    rootNode(),
    mk("ok", "root"),
    mk("lost", "ghost"),
    mk("self", "self"),
    mk("a", "b", "2026-01-01T00:00:01"),
    mk("b", "c", "2026-01-01T00:00:02"),
    mk("c", "b", "2026-01-01T00:00:03"),
    mk("x", "y", "2026-01-01T00:00:04"),
    mk("y", "x", "2026-01-01T00:00:05"),
  ];
  const tree = M.buildTree(nodes);
  const listed = [].concat(...Object.values(tree.children));
  assert.deepEqual(listed.slice().sort(), nodes.filter((n) => n.id !== "root").map((n) => n.id).sort());
  assert.equal(M.descendants(tree, "root").length, nodes.length - 1);
  assert.deepEqual(Object.keys(tree.children).sort(), nodes.map((n) => n.id).sort());
});

test("a duplicated id appears once in the tree (the last node with that id wins)", () => {
  const tree = M.buildTree([
    rootNode(),
    mk("a", "ghost", "2026-01-01T00:00:00"),
    mk("a", "root", "2026-01-02T00:00:00"),
    mk("root", "", "2026-01-03T00:00:00"),
  ]);
  assert.deepEqual(tree.children.root, ["a"]);
  assert.deepEqual(tree.orphans, []);
});

test("buildTree does not mutate its input", () => {
  const nodes = deepFreeze([rootNode(), mk("b", "a"), mk("a", "b"), mk("lost", "ghost")]);
  const before = JSON.stringify(nodes);
  M.buildTree(nodes);
  assert.equal(JSON.stringify(nodes), before);
});

test("ids that collide with Object.prototype members are handled", () => {
  const tree = M.buildTree([rootNode(), mk("__proto__", "root"), mk("constructor", "__proto__")]);
  assert.deepEqual(tree.children.root, ["__proto__"]);
  assert.deepEqual(M.descendants(tree, "root"), ["__proto__", "constructor"]);
  assert.deepEqual(M.descendants(tree, "toString"), []);
  assert.equal(Object.getPrototypeOf(tree.children), Object.prototype);
});

test("descendants is preorder and excludes the node itself", () => {
  const tree = M.buildTree([
    rootNode(),
    mk("q1", "root", "2026-01-01T00:00:01"),
    mk("o1", "q1", "2026-01-01T00:00:02"),
    mk("o2", "q1", "2026-01-01T00:00:03"),
    mk("q2", "root", "2026-01-01T00:00:04"),
    mk("o3", "q2", "2026-01-01T00:00:05"),
  ]);
  assert.deepEqual(M.descendants(tree, "root"), ["q1", "o1", "o2", "q2", "o3"]);
  assert.deepEqual(M.descendants(tree, "q1"), ["o1", "o2"]);
  assert.deepEqual(M.descendants(tree, "o1"), []);
  assert.deepEqual(M.descendants(tree, "missing"), []);
});

test("descendants is loop-safe", () => {
  const tree = { root: "root", children: { root: [], a: ["b"], b: ["a"] }, orphans: [] };
  assert.deepEqual(M.descendants(tree, "a"), ["b"]);
});

test("descendants of an empty tree is empty", () => {
  assert.deepEqual(M.descendants(M.buildTree([]), "root"), []);
});

test("detailLevel thresholds", () => {
  assert.equal(M.detailLevel(0.69), "titles");
  assert.equal(M.detailLevel(0.7), "summary");
  assert.equal(M.detailLevel(1.49), "summary");
  assert.equal(M.detailLevel(1.5), "notes");
  assert.equal(M.detailLevel(0.1), "titles");
  assert.equal(M.detailLevel(4), "notes");
});

test("slugifyUnique", () => {
  const cases = [
    ["Share via git!", [], "share-via-git"],
    ["Share via git!", ["share-via-git"], "share-via-git-2"],
    ["Share via git!", ["share-via-git", "share-via-git-2"], "share-via-git-3"],
    ["日本語", [], "idea"],
    ["  Café  Crème ", [], "cafe-creme"],
    ["Root", ["root"], "root-2"],
  ];
  for (const [title, taken, expected] of cases) {
    assert.equal(M.slugifyUnique(title, taken), expected, JSON.stringify([title, taken]));
  }
});

test("a slug is capped at 48 characters before the suffix", () => {
  const slug = M.slugifyUnique("x".repeat(100), []);
  assert.equal(slug, "x".repeat(48));
  assert.equal(M.slugifyUnique("x".repeat(100), [slug]), "x".repeat(48) + "-2");
});

test("a slug has no trailing hyphen after the cap", () => {
  assert.equal(M.slugifyUnique("a".repeat(47) + " b", []), "a".repeat(47));
});

test("a slug always matches the slug regex", () => {
  for (const title of ["Hello, World!", "  --  ", "日本語", "a/b\\c", "A".repeat(80), ""]) {
    assert.match(M.slugifyUnique(title, []), /^[a-z0-9-]+$/, title);
  }
});

test("takenIds may be any iterable", () => {
  assert.equal(M.slugifyUnique("A", new Set(["a"])), "a-2");
  assert.equal(M.slugifyUnique("A", ["a"][Symbol.iterator]()), "a-2");
  assert.equal(M.slugifyUnique("A"), "a");
});

test("cleanValue", () => {
  assert.equal(M.cleanValue("a\r\nb "), "a b");
  assert.equal(M.cleanValue("x\ny"), "x y");
  assert.equal(M.cleanValue("x\ry"), "x y");
  assert.equal(M.cleanValue("  padded \n"), "padded");
});

test("nowIso is local time as YYYY-MM-DDTHH:MM:SS", () => {
  const s = M.nowIso();
  assert.match(s, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  // an offset-less date-time string parses as local time, so it must be "now" in any timezone
  assert.ok(Math.abs(new Date(s).getTime() - Date.now()) < 5000, s);
});

test("dataBlockText emits no '<' at all and round-trips every string", () => {
  const details = "</script><!-- $& \\1";
  const text = M.dataBlockText("s", [{ id: "a", fields: { title: "x" }, details, notes: "" }]);
  assert.ok(!text.includes("<"), text);
  assert.equal(JSON.parse(text).nodes[0].details, details);
});

test("dataBlockText cannot be broken out of by '<!--' followed by '<script>' (no '-->')", () => {
  const details = "</script><!-- <script> $& \\1 \\\\ ' \" é 日本";
  const text = M.dataBlockText("s", [{ id: "a", fields: { title: "x" }, details, notes: "" }]);
  assert.ok(!text.includes("<"), text);
  assert.ok(text.includes("\\u003c"), text); // the escape is the 6-character \u003c, not a bare '<'
  assert.equal(JSON.parse(text).nodes[0].details, details);
});

test("a '<' in a title, an id or the slug round-trips", () => {
  const nodes = [{ id: "a<b", fields: { title: "a < b", "x<y": "<" }, details: "", notes: "<" }];
  const text = M.dataBlockText("s<t", nodes);
  assert.ok(!text.includes("<"), text);
  const back = JSON.parse(text);
  assert.equal(back.slug, "s<t");
  assert.deepEqual(back.nodes, [{ id: "a<b", fields: { title: "a < b", "x<y": "<" }, details: "", notes: "<" }]);
});

test("a literal backslash-u003c in the text is not confused with an escaped '<'", () => {
  const details = "write \\u003c for less-than, and \\< or \\\\<";
  const text = M.dataBlockText("s", [{ id: "a", fields: {}, details, notes: "" }]);
  assert.ok(!text.includes("<"), text);
  assert.equal(JSON.parse(text).nodes[0].details, details);
});

test("dataBlockText has the documented shape and drops mtime", () => {
  const nodes = [
    { id: "a", fields: { title: "A", parent: "root" }, details: "d", notes: "n", mtime: 12.5 },
    { id: "b", fields: {}, details: "", notes: "" },
  ];
  assert.deepEqual(JSON.parse(M.dataBlockText("my-slug", nodes)), {
    format: 1,
    slug: "my-slug",
    nodes: [
      { id: "a", fields: { title: "A", parent: "root" }, details: "d", notes: "n" },
      { id: "b", fields: {}, details: "", notes: "" },
    ],
  });
  assert.equal(
    M.dataBlockText("s", [nodes[1]]),
    '{"format":1,"slug":"s","nodes":[{"id":"b","fields":{},"details":"","notes":""}]}',
  );
});

test("dataBlockText round-trips awkward strings and escapes '<' in keys and slug too", () => {
  const nasty = "back\\slash \\</x $1 $$ $` $' \"quoted\" \n\t \u2028 日本語 \u{1F600} </ <\\/ <!-- --> ]]>";
  const nodes = [{ id: "a", fields: { "k</y": nasty, title: nasty }, details: nasty, notes: nasty }];
  const text = M.dataBlockText("</s>", nodes);
  assert.ok(!text.includes("<"), text);
  const back = JSON.parse(text);
  assert.equal(back.slug, "</s>");
  assert.deepEqual(back.nodes, [{ id: "a", fields: { "k</y": nasty, title: nasty }, details: nasty, notes: nasty }]);
});

test("dataBlockText keeps the order of fields", () => {
  const nodes = [{ id: "a", fields: { z: "1", a: "2", m: "3" }, details: "", notes: "" }];
  assert.deepEqual(Object.keys(JSON.parse(M.dataBlockText("s", nodes)).nodes[0].fields), ["z", "a", "m"]);
});
