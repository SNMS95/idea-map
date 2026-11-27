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

// ---- v2: sections, focus path, start command and deep link ----

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const SECTION_CASES = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "sections_cases.json"), "utf8"));

function idea(kind, details) {
  return { id: "x", fields: { title: "X", parent: "root", kind }, details, notes: "" };
}

test("exports the v2 helpers", () => {
  for (const name of ["pathTo", "missingSections", "incompleteSections", "sectionsOf", "hasTemplateSections", "starterPrompt",
    "shellQuote", "startCommand", "launchLink"]) {
    assert.equal(typeof M[name], "function", name);
  }
});

test("missingSections agrees with the shared cases file", () => {
  assert.equal(SECTION_CASES.length, 36);
  for (const c of SECTION_CASES) {
    assert.deepEqual(M.missingSections(idea(c.kind, c.details)), c.missing, c.name);
  }
});

test("missingSections looks the kind up exactly and tolerates odd nodes", () => {
  for (const kind of ["constructor", "toString", "__proto__", "hasOwnProperty", " option", "Option", "option "]) {
    assert.deepEqual(M.missingSections(idea(kind, "")), [], kind);
  }
  assert.deepEqual(M.missingSections(idea("topic", "")), ["Problem"]);
  for (const odd of [null, undefined, {}, { fields: null }, { fields: { kind: 5 } }, { fields: { kind: "option" }, details: 7 }]) {
    assert.ok(Array.isArray(M.missingSections(odd)), JSON.stringify(odd));
  }
  assert.deepEqual(M.missingSections({ fields: { kind: "option" } }), ["Hypothesis", "For / Against", "Cheapest test"]);
  const required = M.missingSections(idea("option", ""));
  required.push("mutated");
  assert.deepEqual(M.missingSections(idea("option", "")), ["Hypothesis", "For / Against", "Cheapest test"]);
});

test("sectionsOf and hasTemplateSections use the same scan (fences, exact ### )", () => {
  assert.deepEqual(M.sectionsOf("intro\n### A\n body \n\n### B\n```\n### C\n```\n####  D\n"), [
    { heading: "A", body: "body" },
    { heading: "B", body: "```\n### C\n```\n####  D" },
  ]);
  assert.deepEqual(M.sectionsOf(""), []);
  assert.deepEqual(M.sectionsOf(null), []);
  assert.equal(M.hasTemplateSections(idea("option", "plain text\n#### not one\n ### nor this")), false);
  assert.equal(M.hasTemplateSections(idea("option", "### Hypothesis\n")), true);
  assert.equal(M.hasTemplateSections(idea("option", "```\n### Hypothesis\n```")), false);
  assert.equal(M.hasTemplateSections({ id: "x" }), false);
});

test("the research-demo example: only calibration is incomplete; visual-id has no structured ideas", () => {
  const nodes = require("node:fs").readdirSync(path.join(__dirname, "..", "..", "examples", "research-demo"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => {
      const text = fs.readFileSync(path.join(__dirname, "..", "..", "examples", "research-demo", name), "utf8");
      const kind = /^kind: *(\S*)/m.exec(text)[1];
      const body = text.split("\n---\n").slice(1).join("\n---\n").split("\n## Notes")[0];
      return { name, node: idea(kind, body) };
    });
  const flagged = nodes.filter((n) => M.incompleteSections(n.node).length > 0).map((n) => n.name);
  assert.deepEqual(flagged, ["calibration.md"]);
  const cal = nodes.find((n) => n.name === "calibration.md").node;
  assert.deepEqual(M.missingSections(cal), ["Cheapest test"]);
  const visual = path.join(__dirname, "..", "..", "examples", "visual-id");
  for (const name of fs.readdirSync(visual).filter((n) => n.endsWith(".md"))) {
    const text = fs.readFileSync(path.join(visual, name), "utf8");
    assert.equal(M.hasTemplateSections(idea("option", text)), false, name);
    assert.deepEqual(M.incompleteSections(idea("option", text)), [], name);
  }
});

test("incompleteSections flags only ideas that started the template", () => {
  const calibration = idea("option", "### Hypothesis\nA guess.\n\n### For / Against\nFor: x.\n");
  assert.deepEqual(M.incompleteSections(calibration), ["Cheapest test"]);
  assert.deepEqual(M.incompleteSections(idea("option", "### Hypothesis\nA.\n### For / Against\nB.\n### Cheapest test\nC.\n")), []);
  assert.deepEqual(M.incompleteSections(idea("question", "### Decision needed\n\n")), ["Decision needed", "Criteria"]);
  // unstructured: no "### " section at all (missingSections alone would flag every section)
  assert.deepEqual(M.missingSections(idea("option", "Just prose.\n#### deeper\n ### indented")).length, 3);
  assert.deepEqual(M.incompleteSections(idea("option", "Just prose.\n#### deeper\n ### indented")), []);
  assert.deepEqual(M.incompleteSections(idea("option", "")), []);
  assert.deepEqual(M.incompleteSections(idea("topic", "```\n### Problem\n```\n")), []); // only a fenced fake heading
  for (const odd of [null, undefined, {}, { id: "x" }, { fields: null, details: "### Problem\n" },
    { fields: { kind: "option" }, details: 7 }, { fields: { kind: "option" }, details: ["### Hypothesis"] }]) {
    assert.deepEqual(M.incompleteSections(odd), [], JSON.stringify(odd));
  }
  assert.deepEqual(M.incompleteSections(idea("idea", "### Hypothesis\n")), []); // unknown kind
  assert.deepEqual(M.incompleteSections(idea("constructor", "### Hypothesis\n")), []);
});

test("pathTo returns root..id, [] for unknown, and survives ids like constructor", () => {
  const tree = M.buildTree([
    rootNode(), mk("q", "root"), mk("a", "q"), mk("constructor", "a"), mk("__proto__", "root"), mk("lost", "ghost"),
  ]);
  assert.deepEqual(M.pathTo(tree, "root"), ["root"]);
  assert.deepEqual(M.pathTo(tree, "a"), ["root", "q", "a"]);
  assert.deepEqual(M.pathTo(tree, "constructor"), ["root", "q", "a", "constructor"]);
  assert.deepEqual(M.pathTo(tree, "__proto__"), ["root", "__proto__"]);
  assert.deepEqual(M.pathTo(tree, "lost"), ["root", "lost"]); // an orphan hangs under the root
  for (const id of ["nope", "toString", "hasOwnProperty", "", null, undefined, 5]) {
    assert.deepEqual(M.pathTo(tree, id), [], String(id));
  }
  assert.deepEqual(M.pathTo({ root: null, children: {}, orphans: [] }, "root"), []);
  assert.deepEqual(M.pathTo(null, "root"), []);
  // a hand-made tree with a loop below the root still terminates
  const loopy = { root: "root", children: { root: ["a"], a: ["b"], b: ["a"] } };
  assert.deepEqual(M.pathTo(loopy, "b"), ["root", "a", "b"]);
  assert.deepEqual(M.pathTo(loopy, "c"), []);
});

const PROMPT_FOR = (slug, id) => "Continue the idea map brainstorms/" + slug + " on branch " + id +
  ": use the ideamap skill's context command and pick up from its State of play.";

test("starterPrompt only for slug-shaped input and never includes a title", () => {
  assert.equal(M.starterPrompt("research-demo", "calibration"), PROMPT_FOR("research-demo", "calibration"));
  assert.equal(M.starterPrompt("a", "root"), PROMPT_FOR("a", "root"));
  assert.equal(M.starterPrompt("x".repeat(64), "y".repeat(64)), PROMPT_FOR("x".repeat(64), "y".repeat(64)));
  for (const [slug, id] of [
    ["", "a"], ["a", ""], ["My Ideas", "a"], ["a", "A"], ["a", "a b"], ["a", "a\n"], ["a\n", "a"], ["a/b", "a"],
    ["a", "../x"], ["café", "a"], ["a", "x".repeat(65)], ["x".repeat(65), "a"], [null, "a"], ["a", null],
    [5, "a"], ["a", ["a"]], ["a", "a;rm"], ["a", "a'b"], ["a", "ａ"],
  ]) {
    assert.equal(M.starterPrompt(slug, id), null, JSON.stringify([slug, id]));
  }
});

function shellRoundTrip(quoted) {
  return execFileSync("sh", ["-c", "printf %s " + quoted], { encoding: "utf8" });
}

test("shellQuote handles ' \" $() backticks spaces and refuses control characters", () => {
  const samples = [
    "plain", "with space", "it's", "a'b'c", "'", "''", "\"double\"", "$(touch /tmp/ideamap-pwned)", "`id`",
    "$HOME", "${HOME}", "back\\slash", "\\", "*", "~", "~/x", "a;b|c&d>e<f", "-n", "-e x", "--", "日本語 café",
    "\u{1F600}", "!event", "#hash", "a  b", " lead", "trail ", "",
  ];
  for (const s of samples) {
    const quoted = M.shellQuote(s);
    assert.equal(typeof quoted, "string", s);
    assert.ok(quoted.startsWith("'") && quoted.endsWith("'"), quoted);
    assert.equal(shellRoundTrip(quoted), s, s);
  }
  assert.equal(M.shellQuote("it's"), "'it'\\''s'");
  assert.equal(M.shellQuote(""), "''");
  for (const bad of ["a\nb", "a\rb", "a\tb", "\x00", "a\x1bb", "\x7f", "\x1f", "x\n"]) {
    assert.equal(M.shellQuote(bad), null, JSON.stringify(bad));
  }
  for (const notText of [null, undefined, 5, {}, ["a"], true]) {
    assert.equal(M.shellQuote(notText), null, String(notText));
  }
});

test("startCommand and launchLink encode a project path with spaces and quotes and are null for newline paths", () => {
  const project = "/Users/me/My Project's \"best\" $(x) `y`";
  const prompt = PROMPT_FOR("research-demo", "calibration");
  const cmd = M.startCommand(project, prompt);
  assert.equal(cmd, "cd " + M.shellQuote(project) + " && claude " + M.shellQuote(prompt));
  assert.equal(cmd, "cd '/Users/me/My Project'\\''s \"best\" $(x) `y`' && claude 'Continue the idea map " +
    "brainstorms/research-demo on branch calibration: use the ideamap skill'\\''s context command and pick up " +
    "from its State of play.'");
  // what a shell makes of the command's two arguments
  const parts = execFileSync("sh", ["-c", "printf '%s\\n' " + M.shellQuote(project) + " " + M.shellQuote(prompt)],
    { encoding: "utf8" });
  assert.equal(parts, project + "\n" + prompt + "\n");

  const link = M.launchLink(project, prompt);
  assert.equal(link, "claude-cli://open?cwd=" + encodeURIComponent(project) + "&q=" + encodeURIComponent(prompt));
  const url = new URL(link);
  assert.equal(url.protocol, "claude-cli:");
  assert.equal(url.searchParams.get("cwd"), project);
  assert.equal(url.searchParams.get("q"), prompt);
  assert.equal(M.launchLink("/a&q=evil#x", prompt), "claude-cli://open?cwd=%2Fa%26q%3Devil%23x&q=" + encodeURIComponent(prompt));

  for (const bad of ["/a\nb", "/a\rb", "/a\tb", "/a\x00", "/a\x1b[31m", "", "/", null, undefined, 5, "\ud800",
    // a hostile or broken server: relative paths, a scheme-looking string, hidden characters
    "relative/dir", "p", "-rf", "~/proj", "javascript:alert(1)", "C:\\Users\\me", "/a\u202Eevil", "/a\u2066b",
    "/a\u200Bb", "/a\u0085b", "/a\u2028b", "/a\u2029b", "/a\u0080b", "/a\u009fb", "/a\u00adb", "/a\ufeffb",
    "/a\udc00b", "/a\ud800"]) {
    assert.equal(M.startCommand(bad, prompt), null, JSON.stringify(bad));
    assert.equal(M.launchLink(bad, prompt), null, JSON.stringify(bad));
  }
  for (const badPrompt of [null, "", "a\nb", 5]) {
    assert.equal(M.startCommand("/p", badPrompt), null, JSON.stringify(badPrompt));
    assert.equal(M.launchLink("/p", badPrompt), null, JSON.stringify(badPrompt));
  }
  assert.equal(M.startCommand("/p", prompt), "cd '/p' && claude " + M.shellQuote(prompt));
  // ordinary non-ASCII paths are still fine
  for (const ok of ["/Users/José/日本語 proj", "/home/me/\u{1F600}", "/a\u00a0b", "/-dash", "/p/"]) {
    assert.equal(M.startCommand(ok, prompt), "cd " + M.shellQuote(ok) + " && claude " + M.shellQuote(prompt), ok);
    assert.equal(M.launchLink(ok, prompt), "claude-cli://open?cwd=" + encodeURIComponent(ok) + "&q=" + encodeURIComponent(prompt), ok);
  }
});
