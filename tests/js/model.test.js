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

test("detailLevel thresholds (v3: titles until 1.1, summary until 2.2, then notes)", () => {
  assert.equal(M.detailLevel(1.09), "titles");
  assert.equal(M.detailLevel(1.1), "summary");
  assert.equal(M.detailLevel(1.11), "summary");
  assert.equal(M.detailLevel(2.19), "summary");
  assert.equal(M.detailLevel(2.2), "notes");
  assert.equal(M.detailLevel(2.21), "notes");
  assert.equal(M.detailLevel(1), "titles"); // the v2 summary zone (0.7..1.5) starts as titles now
  assert.equal(M.detailLevel(0.7), "titles");
  assert.equal(M.detailLevel(1.5), "summary");
  assert.equal(M.detailLevel(0.08), "titles");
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
  ": use the ideamap skill's context command and pick up from its Work log.";

test("starterPrompt ends by pointing at the Work log, not at the old State of play", () => {
  const prompt = M.starterPrompt("research-demo", "calibration");
  assert.ok(prompt.endsWith("pick up from its Work log."), prompt);
  assert.ok(!prompt.includes("State of play"), prompt);
});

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
    "from its Work log.'");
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

/* -- review aids: needsReview, pendingDecisions, reviewQueue -- */

const REVIEW_CASES = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "review_cases.json"), "utf8"));
const REF = "2026-11-26T10:00:00";
const refMs = () => Date.parse(REF); // local time, as the app and the Python side read these stamps

function reviewPair(c) {
  const fields = { title: "n", parent: c.is_root ? "" : "root", kind: c.is_root ? "topic" : "option" };
  if (c.created !== null) fields.created = c.created;
  if (c.reviewed !== null) fields.reviewed = c.reviewed;
  const node = { id: c.is_root ? "root" : "n", fields, details: "", notes: "" };
  if (c.mtime !== null) node.mtime = (Date.parse(c.mtime.at) + c.mtime.plus * 1000) / 1000;
  if (c.is_root) return { node, root: node };
  const rootFields = { title: "r", parent: "", kind: "topic", created: "2026-01-01T00:00:00" };
  if (c.root_reviewed !== null) rootFields.reviewed = c.root_reviewed;
  return { node, root: { id: "root", fields: rootFields, details: "", notes: "" } };
}

test("exports the review helpers", () => {
  for (const name of ["needsReview", "pendingDecisions", "reviewQueue", "reviewStampMs"]) {
    assert.equal(typeof M[name], "function", name);
  }
});

test("needsReview agrees with the shared review cases file", () => {
  assert.ok(REVIEW_CASES.length >= 50);
  for (const c of REVIEW_CASES) {
    const { node, root } = reviewPair(c);
    assert.equal(M.needsReview(node, root, Date.now()), c.expect, c.name);
  }
});

test("needsReview: the 5000 ms tolerance edge on both sides", () => {
  const reviewed = { id: "n", fields: { reviewed: REF, created: "2026-11-26T09:00:00" } };
  const at = (ms) => Object.assign({}, reviewed, { mtime: (refMs() + ms) / 1000 });
  assert.equal(M.needsReview(at(5000), null, 0), false);
  assert.equal(M.needsReview(at(4999), null, 0), false);
  assert.equal(M.needsReview(at(5001), null, 0), true);
  assert.equal(M.needsReview(at(5250), null, 0), true);
  // the same edge against the root's baseline
  const root = { id: "root", fields: { reviewed: REF } };
  const plain = (ms) => ({ id: "n", fields: { created: "2026-11-26T09:00:00" }, mtime: (refMs() + ms) / 1000 });
  assert.equal(M.needsReview(plain(5000), root, 0), false);
  assert.equal(M.needsReview(plain(5001), root, 0), true);
});

test("needsReview: an mtime that is not a positive finite number means standalone (no file times)", () => {
  const root = { id: "root", fields: { reviewed: REF } };
  for (const mtime of [undefined, null, "1795683700", NaN, Infinity, -Infinity, 0, -5, {}, [1795683700]]) {
    const node = { id: "n", fields: { reviewed: "2026-11-26T09:00:00", created: "2026-11-26T09:00:00" }, mtime };
    assert.equal(M.needsReview(node, root, Date.now()), false, String(mtime));
  }
  // what the memory store hands out (a small counter) is never read as a file time either
  const counter = { id: "n", fields: { reviewed: REF, created: "2026-11-26T09:00:00" }, mtime: 7 };
  assert.equal(M.needsReview(counter, root, Date.now()), false);
});

test("needsReview: only a number mtime is a file time; anything else never makes an idea stale (rule a)", () => {
  const root = { id: "root", fields: { reviewed: REF } };
  const far = 99999999999; // year 5138: far later than any review here
  const staleIdea = (mtime) => ({ id: "n", fields: { reviewed: REF, created: "2026-11-26T09:00:00" }, mtime });
  assert.equal(M.needsReview(staleIdea(far), root, 0), true); // the control: a number is read
  for (const mtime of [String(far), [far], new Number(far), { valueOf: () => far }, true, undefined, null, NaN, Infinity]) {
    assert.equal(M.needsReview(staleIdea(mtime), root, 0), false, String(mtime));
    assert.equal(M.needsReview(staleIdea(mtime), null, 0), false, String(mtime));
  }
});

test("needsReview: an mtime of 0 or below is no file time, even where 1970-01-01 local is before the epoch", () => {
  // East of UTC a 1970-01-01T00:00:00 stamp is a negative epoch time, so only the mtime > 0 guard keeps a
  // zero or negative mtime from counting as a change. Run in a fixed zone, whatever this machine's is.
  const script = "const M = require(" + JSON.stringify(path.join(__dirname, "..", "..", "skills", "ideamap", "app", "model.js")) +
    "); const n = (mtime) => ({ id: 'n', fields: { reviewed: '1970-01-01T00:00:00' }, mtime });" +
    "console.log(JSON.stringify([0, -1, -1e-9, 1].map((t) => M.needsReview(n(t), null, 0))));";
  const out = execFileSync(process.execPath, ["-e", script], { encoding: "utf8", env: Object.assign({}, process.env, { TZ: "Asia/Kolkata" }) });
  assert.deepEqual(JSON.parse(out), [false, false, false, true]); // 1 s after the epoch is 5.5 h after that stamp
});

test("needsReview tolerates odd nodes and roots", () => {
  const root = { id: "root", fields: { reviewed: REF } };
  for (const odd of [null, undefined, 5, "n", {}, { fields: null }, { fields: 5 }, { id: "n" },
    { id: "n", fields: { reviewed: 5 } }, { id: "n", fields: { created: ["2026-11-26T11:00:00"] } }]) {
    assert.equal(M.needsReview(odd, root, 0), false, JSON.stringify(odd));
  }
  const fresh = { id: "n", fields: { created: "2026-11-26T11:00:00" } };
  for (const oddRoot of [null, undefined, 5, {}, { fields: null }, { fields: { reviewed: 5 } }]) {
    assert.equal(M.needsReview(fresh, oddRoot, 0), false, JSON.stringify(oddRoot));
  }
  assert.equal(M.needsReview(fresh, root, 0), true);
  // field names that are Object.prototype members are just missing fields
  const proto = { id: "n", fields: Object.create(null) };
  proto.fields.created = "2026-11-26T11:00:00";
  assert.equal(M.needsReview(proto, root, 0), true);
  assert.equal(M.needsReview({ id: "n", fields: { constructor: "x", toString: "y" } }, root, 0), false);
});

test("reviewStampMs reads only local YYYY-MM-DDTHH:MM:SS", () => {
  assert.equal(M.reviewStampMs(REF), new Date(2026, 10, 26, 10, 0, 0).getTime());
  for (const bad of ["", "2026-11-26", "2026-02-29T00:00:00", "2026-11-26T10:00:00Z", null, 5, undefined,
    "1969-12-31T23:59:59", "0001-01-01T00:00:00", "9999-01-01T00:00:00", "9999-12-31T23:59:59"]) {
    assert.ok(Number.isNaN(M.reviewStampMs(bad)), JSON.stringify(bad));
  }
  assert.equal(M.reviewStampMs("2028-02-29T00:00:00"), new Date(2028, 1, 29).getTime()); // a leap day is fine
  // the valid years are 1970..9998, as in card.py (where datetime.timestamp() is defined everywhere)
  assert.equal(M.reviewStampMs("1970-01-01T00:00:00"), new Date(1970, 0, 1).getTime());
  assert.equal(M.reviewStampMs("9998-12-31T23:59:59"), new Date(9998, 11, 31, 23, 59, 59).getTime());
});

function q(id, parent = "root", extra = {}) {
  return mk(id, parent, "2026-01-01T00:00:00", Object.assign({ kind: "question", status: "open" }, extra));
}
function opt(id, parent, status = "open") {
  return mk(id, parent, "2026-01-01T00:00:01", { kind: "option", status });
}

test("pendingDecisions: questions with options and none chosen, in map order", () => {
  const nodes = [
    rootNode(),
    q("q1"), opt("a", "q1"), opt("b", "q1", "rejected"),
    q("q2"), opt("c", "q2", "chosen"), opt("d", "q2"),
    q("q3"), // no options yet: nothing to decide
    q("q4", "a"), opt("e", "q4", "parked"),
    opt("loose", "root"), q("q5", "loose"), opt("f", "q5", "open"),
  ];
  const tree = M.buildTree(nodes);
  assert.deepEqual(M.pendingDecisions(tree, nodes), ["q1", "q4", "q5"]);
  // an option with children is not a decision; a question child counts as "not chosen"
  const more = nodes.concat([q("q6"), q("sub", "q6")]);
  assert.deepEqual(M.pendingDecisions(M.buildTree(more), more), ["q1", "q4", "q6", "q5"]); // q6 sorts before "loose"
});

test("pendingDecisions survives ids like constructor, cycles and odd input", () => {
  const nodes = [
    rootNode(), q("constructor"), opt("__proto__", "constructor"), q("toString"), opt("hasOwnProperty", "toString", "chosen"),
    q("valueOf"),
  ];
  const tree = M.buildTree(nodes);
  assert.deepEqual(M.pendingDecisions(tree, nodes), ["constructor"]);
  // a hand-made tree with a loop and a child the nodes do not have
  const loopy = { root: "root", children: { root: ["qa"], qa: ["x", "ghost"], x: ["qa"] } };
  const loopNodes = [rootNode(), q("qa"), opt("x", "qa")];
  assert.deepEqual(M.pendingDecisions(loopy, loopNodes), ["qa"]);
  // a question without a children entry at all, named like an Object.prototype member
  const bare = { root: "root", children: { root: ["toString", "constructor"] } };
  assert.deepEqual(M.pendingDecisions(bare, [rootNode(), q("toString"), q("constructor")]), []);
  const onlyGhosts = { root: "root", children: { root: ["qa"], qa: ["ghost"] } };
  assert.deepEqual(M.pendingDecisions(onlyGhosts, [rootNode(), q("qa")]), []);
  for (const [tree2, nodes2] of [[null, nodes], [{ root: null, children: {} }, nodes], [tree, null], [tree, []], [undefined, undefined]]) {
    assert.deepEqual(M.pendingDecisions(tree2, nodes2), []);
  }
});

test("reviewQueue lists pending decisions and ideas to review; mtimes only count in server mode", () => {
  const stale = (refMs() + 60000) / 1000;
  const nodes = [
    { id: "root", fields: { title: "r", parent: "", kind: "topic", created: "2026-01-01T00:00:00", reviewed: REF }, mtime: refMs() / 1000 },
    { id: "q1", fields: { title: "q", parent: "root", kind: "question", status: "open", created: "2026-11-26T11:00:00" }, mtime: stale },
    { id: "a", fields: { title: "a", parent: "q1", kind: "option", status: "open", created: "2026-11-26T09:00:00" }, mtime: stale },
    { id: "b", fields: { title: "b", parent: "q1", kind: "option", status: "open", created: "2026-11-26T09:00:00", reviewed: REF }, mtime: refMs() / 1000 },
  ];
  const tree = M.buildTree(nodes);
  assert.deepEqual(M.reviewQueue(nodes, tree, { useMtime: true }), { pending: ["q1"], changed: ["q1", "a"] });
  assert.deepEqual(M.reviewQueue(nodes, tree, { useMtime: false }), { pending: ["q1"], changed: ["q1"] });
  assert.deepEqual(M.reviewQueue(nodes, tree), { pending: ["q1"], changed: ["q1"] }); // standalone unless asked
  // without a root reviewed nothing is new or changed, whatever the file times say
  const v1 = nodes.map((n) => n.id === "root" ? Object.assign({}, n, { fields: Object.assign({}, n.fields, { reviewed: "" }) }) : n);
  assert.deepEqual(M.reviewQueue(v1, tree, { useMtime: true }), { pending: ["q1"], changed: [] });
  assert.deepEqual(M.reviewQueue([], { root: null, children: {}, orphans: [] }, { useMtime: true }), { pending: [], changed: [] });
  assert.deepEqual(M.reviewQueue(null, null), { pending: [], changed: [] });
  assert.deepEqual(nodes[1].mtime, stale); // never mutates its input
});

/* -- v3: a readable map (wrapping, zoom constants, fitting and the peek) -- */

// One unit per code point: a monospace stand-in for the canvas measure.
function counting() {
  const fn = (s) => { fn.calls++; return Array.from(s).length; };
  fn.calls = 0;
  return fn;
}
const mono = (s) => Array.from(s).length;
const wellFormed = (s) => { try { encodeURIComponent(s); return true; } catch (e) { return false; } };

test("exports the v3 map helpers and zoom constants", () => {
  for (const name of ["wrapText", "wheelDelta", "fitView", "placePeek"]) {
    assert.equal(typeof M[name], "function", name);
  }
  assert.equal(M.ZOOM_MIN, 0.08);
  assert.equal(M.ZOOM_MAX, 4);
  assert.equal(M.FIT_MAX, 2.2);
  assert.equal(M.SELECT_SCALE, 1.6);
  assert.equal(M.SUMMARY_SCALE, 1.1);
  assert.equal(M.NOTES_SCALE, 2.2);
  assert.equal(M.detailLevel(M.SUMMARY_SCALE), "summary");
  assert.equal(M.detailLevel(M.NOTES_SCALE), "notes");
  // fit-to-view may never go past the zoom limits, nor zoom to selection
  assert.ok(M.ZOOM_MIN < M.FIT_MAX && M.FIT_MAX <= M.ZOOM_MAX);
  assert.ok(M.ZOOM_MIN < M.SELECT_SCALE && M.SELECT_SCALE <= M.ZOOM_MAX);
  assert.equal(M.detailLevel(M.ZOOM_MAX), "notes"); // deep zoom reaches every level
  assert.equal(M.detailLevel(M.SELECT_SCALE), "summary"); // zoom to selection shows the summaries
});

test("wrapText: empty or blank text has no lines", () => {
  for (const t of ["", "   ", "\n\t ", null, undefined, 42]) {
    assert.deepEqual(M.wrapText(t, 10, mono, 3), [], String(t));
  }
  assert.deepEqual(M.wrapText("text", 10, mono, 0), []);
  assert.deepEqual(M.wrapText("text", 10, mono, NaN), []);
});

test("wrapText: greedy word wrap, exact fit, whitespace collapsed", () => {
  assert.deepEqual(M.wrapText("aaa bb", 6, mono, 2), ["aaa bb"]); // exactly maxWidth fits
  assert.deepEqual(M.wrapText("aaa bbb", 6, mono, 2), ["aaa", "bbb"]);
  assert.deepEqual(M.wrapText("  one \n two\t\tthree  ", 9, mono, 3), ["one two", "three"]);
  assert.deepEqual(M.wrapText("short", 50, mono, 5), ["short"]);
});

test("wrapText: a word wider than the box is hard-broken", () => {
  assert.deepEqual(M.wrapText("abcdefghijkl", 5, mono, 3), ["abcde", "fghij", "kl"]);
  assert.deepEqual(M.wrapText("ab cdefghijkl", 5, mono, 4), ["ab", "cdefg", "hijkl"]);
  // a box narrower than one character still moves on, one code point per line
  assert.deepEqual(M.wrapText("abc", 0.5, mono, 5), ["a", "b", "c"]);
});

test("wrapText: the last allowed line ends with an ellipsis (inside the width) when text remains", () => {
  assert.deepEqual(M.wrapText("one two three four five six", 9, mono, 2), ["one two", "three fo…"]);
  assert.deepEqual(M.wrapText("abcdefghijklmnop", 5, mono, 3), ["abcde", "fghij", "klmn…"]);
  assert.deepEqual(M.wrapText("one two three", 9, mono, 2), ["one two", "three"]); // all of it fits: no ellipsis
  for (const line of M.wrapText("lorem ipsum dolor sit amet ".repeat(20), 12, mono, 4)) {
    assert.ok(mono(line) <= 12, line);
  }
});

test("wrapText: maxLines 1 cuts the whole text into one line", () => {
  assert.deepEqual(M.wrapText("hello world", 8, mono, 1), ["hello w…"]);
  assert.deepEqual(M.wrapText("hello world", 11, mono, 1), ["hello world"]);
  assert.deepEqual(M.wrapText("hello", 0.5, mono, 1), ["…"]); // not even one character fits beside it
});

test("wrapText: CJK and emoji wrap at code points and never split a surrogate pair", () => {
  assert.deepEqual(M.wrapText("数据漂移检测需要更稳健", 4, mono, 3), ["数据漂移", "检测需要", "更稳健"]);
  const emoji = "😀😁😂🤣😃😄😅😆😉😊";
  const lines = M.wrapText(emoji, 3, mono, 3);
  assert.deepEqual(lines, ["😀😁😂", "🤣😃😄", "😅😆…"]);
  lines.forEach((l) => assert.ok(wellFormed(l), l));
  // a measure in UTF-16 units (each emoji is 2 wide) must not tempt it into halves either
  const units = (s) => s.length;
  M.wrapText(emoji, 3, units, 5).forEach((l) => assert.ok(wellFormed(l), l));
  M.wrapText("a" + emoji, 2, units, 10).forEach((l) => assert.ok(wellFormed(l), l));
});

test("wrapText: ZWJ sequences may split between lines but never into lone surrogates", () => {
  const family = "👩‍👩‍👧‍👦";
  for (const width of [1, 2, 3, 5]) {
    const lines = M.wrapText(family.repeat(6) + " " + family, width, mono, 4);
    assert.ok(lines.length > 0 && lines.length <= 4);
    lines.forEach((l) => assert.ok(wellFormed(l), width + ": " + JSON.stringify(l)));
  }
});

test("wrapText: a 1 MB text is bounded work (few measurements, fast)", () => {
  const cases = ["word ".repeat(200000), "x".repeat(1000000), "😀".repeat(500000), " ".repeat(500000) + "tail"];
  for (const text of cases) {
    const measure = counting();
    const started = Date.now();
    const lines = M.wrapText(text, 40, measure, 5);
    assert.ok(Date.now() - started < 500, "took " + (Date.now() - started) + " ms");
    assert.ok(measure.calls <= 5 * 200 + 100, "measured " + measure.calls + " times");
    assert.ok(lines.length <= 5);
    lines.forEach((l) => { assert.ok(mono(l) <= 40, l); assert.ok(wellFormed(l)); });
  }
  // even with a box so wide that everything would fit, the text considered is capped and cut
  const wide = counting();
  const one = M.wrapText("ab ".repeat(400000), 1e9, wide, 2);
  assert.ok(wide.calls <= 2 * 200 + 100, "measured " + wide.calls + " times");
  assert.equal(one.length, 1);
  assert.ok(one[0].endsWith("…"));
  assert.ok(one[0].length <= 2 * 200 + 1);
});

test("wheelDelta: stronger pixel zoom, d3's line/page modes, pinch (ctrlKey) x10", () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, a + " != " + b);
  close(M.wheelDelta({ deltaY: 100, deltaMode: 0 }), -0.35);
  close(M.wheelDelta({ deltaY: -100, deltaMode: 0 }), 0.35);
  close(M.wheelDelta({ deltaY: 3, deltaMode: 1 }), -0.15);
  close(M.wheelDelta({ deltaY: 1, deltaMode: 2 }), -1);
  close(M.wheelDelta({ deltaY: 10, deltaMode: 0, ctrlKey: true }), -0.35);
  close(M.wheelDelta({ deltaY: 0, deltaMode: 0 }), 0);
  assert.equal(M.wheelDelta({}), 0);
});

test("fitView: centres a box at the largest scale that fits, capped, never below the floor", () => {
  const box = { x0: 0, x1: 100, y0: 0, y1: 50 };
  assert.deepEqual(M.fitView(box, 300, 200, 50, 10, 0.1), { x: 50, y: 50, k: 2 });
  const capped = M.fitView(box, 3000, 2000, 50, 2.2, 0.1);
  assert.equal(capped.k, 2.2);
  assert.equal(capped.x, 1500 - 2.2 * 50);
  assert.equal(capped.y, 1000 - 2.2 * 25);
  assert.equal(M.fitView({ x0: 0, x1: 1e6, y0: 0, y1: 10 }, 300, 200, 40, 2, 0.08).k, 0.08);
  assert.equal(M.fitView(box, 60, 60, 40, 2, 0.08).k, 0.08); // no room at all
  assert.equal(M.fitView(box, 0, 200, 40, 2, 0.08), null);
  assert.equal(M.fitView({ x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity }, 300, 200, 40, 2, 0.08), null);
});

test("placePeek: over the card by default, pushed into view, but always covering the card", () => {
  const card = { x: 100, y: 100, w: 200, h: 40 };
  const size = { w: 300, h: 120 };
  const view = { x0: 0, y0: 0, x1: 1000, y1: 1000 };
  assert.deepEqual(M.placePeek(card, size, view, 10), { x: 100, y: 100 });
  // near the right edge: moved left, at most until its right edge meets the card's
  assert.deepEqual(M.placePeek(card, size, { x0: 0, y0: 0, x1: 350, y1: 1000 }, 10), { x: 40, y: 100 });
  // a view narrower than the peek: its left side (where the text starts) stays in view
  assert.deepEqual(M.placePeek(card, size, { x0: 0, y0: 0, x1: 250, y1: 1000 }, 10), { x: 10, y: 100 });
  // near the bottom: moved up, at most until its bottom meets the card's
  assert.deepEqual(M.placePeek(card, size, { x0: 0, y0: 0, x1: 1000, y1: 200 }, 10), { x: 100, y: 70 });
  assert.deepEqual(M.placePeek(card, size, { x0: 0, y0: 0, x1: 1000, y1: 120 }, 10), { x: 100, y: 20 });
  // a card scrolled off to the left: the peek never leaves it to chase the view
  assert.deepEqual(M.placePeek(card, size, { x0: 400, y0: 0, x1: 1400, y1: 1000 }, 10), { x: 100, y: 100 });
  // a peek smaller than the card stays on the card's corner
  assert.deepEqual(M.placePeek(card, { w: 50, h: 20 }, { x0: 0, y0: 0, x1: 120, y1: 110 }, 10), { x: 100, y: 100 });
  // ... and slides inside the card (never off it) to stay in view, as when zoomed in past the peek's cap
  assert.deepEqual(M.placePeek(card, { w: 50, h: 20 }, { x0: 150, y0: 115, x1: 1000, y1: 1000 }, 10), { x: 160, y: 120 });
  assert.deepEqual(M.placePeek(card, { w: 50, h: 20 }, { x0: 400, y0: 400, x1: 1000, y1: 1000 }, 10), { x: 250, y: 120 });
});

/* -- v3 fix round 1: no lone surrogates after the cut, the line cap, the peek's on-screen size -- */

test("wrapText: a cut at the character cap never leaves half a surrogate pair (regression)", () => {
  const text = "a" + " ".repeat(398) + "😀tail"; // the 400-unit slice ended inside the emoji
  const lines = M.wrapText(text, 10, mono, 1);
  assert.deepEqual(lines, ["a…"]);
  lines.forEach((l) => assert.ok(wellFormed(l), JSON.stringify(l)));
});

test("wrapText: at most 50 lines, whatever maxLines asks for", () => {
  const lines = M.wrapText("a ".repeat(100), 1, mono, 1000);
  assert.equal(lines.length, 50);
  assert.equal(lines[49], "…"); // more remains and "a…" is wider than 1
  assert.equal(M.wrapText("a ".repeat(100), 1, mono, Infinity).length, 50);
  assert.equal(M.wrapText("a ".repeat(40), 1, mono, 1000).length, 40);
});

test("wrapText property: random mixed text never yields a lone surrogate or too many lines", () => {
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const pieces = [
    () => "word".slice(0, 1 + rnd(4)), () => "x".repeat(1 + rnd(300)), () => " ".repeat(1 + rnd(400)),
    () => "\t", () => "\n", () => "😀", () => "🇯🇵", () => "👩‍👩‍👧‍👦", () => "数据漂移", () => "é",
  ];
  const units = (s) => s.length;
  for (let i = 0; i < 3000; i++) {
    let text = "";
    const count = rnd(40);
    for (let j = 0; j < count; j++) text += pieces[rnd(pieces.length)]();
    const maxLines = 1 + rnd(6);
    const width = 1 + rnd(30);
    const measure = rnd(2) ? mono : units;
    const lines = M.wrapText(text, width, measure, maxLines);
    assert.ok(lines.length <= maxLines, "case " + i);
    lines.forEach((l) => assert.ok(wellFormed(l), "case " + i + ": " + JSON.stringify(l)));
  }
});

test("peekLayout: readable when zoomed out, capped when zoomed in, at most a share of the map", () => {
  const opts = { width: 320, minK: 1, maxK: 1.3, maxShare: 0.6, minWidth: 160 };
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " != " + b);
  let p = M.peekLayout(0.5, 1000, opts); // zoomed out: drawn at its 100% size
  close(p.scale, 2); assert.equal(p.width, 320);
  p = M.peekLayout(1.2, 1000, opts); // between the limits: map units
  close(p.scale, 1); assert.equal(p.width, 320);
  p = M.peekLayout(2.6, 1000, opts); // zoomed in: stops growing at its 130% size
  close(p.scale, 0.5); assert.equal(p.width, 320);
  close(M.peekLayout(4, 1000, opts).scale, 1.3 / 4);
  p = M.peekLayout(0.3, 440, opts); // a narrow map: at most 60% of it on screen, fewer words per line
  assert.equal(p.width, 264); close(p.scale, 1 / 0.3);
  assert.equal(M.peekLayout(1, 441, opts).width, 264); // whole units, so small resizes do not rewrap
  assert.equal(M.peekLayout(2, 440, opts).width, Math.floor(264 / 1.3));
  assert.equal(M.peekLayout(1, 100, opts).width, 160); // never narrower than minWidth
  assert.equal(M.peekLayout(1, 0, opts).width, 320); // a map with no size yet
  for (const k of [0.08, 0.5, 1, 1.15, 1.3, 2, 4]) { // on-screen size = width * k * scale
    const q = M.peekLayout(k, 1000, opts);
    assert.ok(q.width * k * q.scale <= 320 * 1.3 + 1e-9 && q.width * k * q.scale >= 320 - 1e-9, String(k));
  }
});
