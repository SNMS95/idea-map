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
    assert.equal(M.startCommand(ok, prompt), "cd " + M.shellWord(ok) + " && claude " + M.shellQuote(prompt), ok);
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
  const family = "👩\u200d👩\u200d👧\u200d👦";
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
    () => "\t", () => "\n", () => "😀", () => "🇯🇵", () => "👩\u200d👩\u200d👧\u200d👦", () => "数据漂移", () => "é",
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

/* -- v3: stage and confidence colours, the legend's tables, NEW, card geometry -- */

const WORKLOG_CASES = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "worklog_cases.json"), "utf8"));

test("exports the v3 colour, legend and NEW helpers", () => {
  for (const name of ["workLogOf", "stageOf", "confidenceOf", "unseenIds", "parseSeen", "rememberSeen"]) {
    assert.equal(typeof M[name], "function", name);
  }
  assert.equal(M.SEEN_CAP, 2000);
});

test("workLogOf agrees with the shared Work log cases (the same file Python's split_work_log passes)", () => {
  assert.ok(WORKLOG_CASES.length >= 20);
  for (const c of WORKLOG_CASES) {
    assert.equal(M.workLogOf(c.details), c.body || "", c.name);
  }
  for (const odd of [undefined, null, 42, {}, []]) assert.equal(M.workLogOf(odd), "");
});

function withLog(node, heading = "Work log") {
  return Object.assign({}, node, { details: "### Hypothesis\nH.\n\n### " + heading + "\nTried: x.\n" });
}

test("stageOf: options, questions and the topic, as the spec defines them", () => {
  const nodes = [
    rootNode(),
    opt("fresh", "root"),
    withLog(opt("busy", "root")),
    withLog(opt("legacy", "root"), "State of play"),
    withLog(opt("legacy-caps", "root"), "STATE OF PLAY  "),
    Object.assign(opt("blank-log", "root"), { details: "### Work log\n   \n" }),
    Object.assign(opt("fenced-log", "root"), { details: "```\n### Work log\nfake\n```\n" }),
    opt("won", "root", "chosen"),
    withLog(opt("lost", "root", "rejected")),
    withLog(opt("later", "root", "parked")),
    q("pending"), opt("p1", "pending"), opt("p2", "pending", "rejected"),
    q("by-child"), opt("c1", "by-child", "chosen"), opt("c2", "by-child"),
    q("by-self", "root", { status: "chosen" }),
    q("empty-q"),
    withLog(q("empty-q-log")),
    q("dropped-q", "root", { status: "rejected" }), opt("d1", "dropped-q", "chosen"),
    q("parked-q", "root", { status: "parked" }), opt("pq1", "parked-q"),
    q("only-sub", "root"), q("sub", "only-sub"),
    mk("plain", "root", "2026-01-01T00:00:00", { status: "open" }), // no kind: an option-like idea
    mk("odd-status", "root", "2026-01-01T00:00:00", { kind: "option", status: "maybe" }),
  ];
  const tree = M.buildTree(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const expect = {
    root: "topic", fresh: "not-started", busy: "in-progress", legacy: "in-progress", "legacy-caps": "in-progress",
    "blank-log": "not-started", "fenced-log": "not-started", won: "chosen", lost: "rejected", later: "parked",
    pending: "needs-decision", p1: "not-started", p2: "rejected", "by-child": "decided", c1: "chosen",
    "by-self": "decided", "empty-q": "not-started", "empty-q-log": "not-started", "dropped-q": "rejected",
    "parked-q": "parked", "only-sub": "needs-decision", sub: "not-started", plain: "not-started", "odd-status": "not-started",
  };
  for (const [id, stage] of Object.entries(expect)) {
    assert.equal(M.stageOf(byId.get(id), tree, nodes), stage, id);
  }
  // the root is the topic even when its file says another kind
  const oddRoot = mk("root", "", "2026-01-01T00:00:00", { kind: "question" });
  assert.equal(M.stageOf(oddRoot, M.buildTree([oddRoot]), [oddRoot]), "topic");
  assert.equal(M.stageOf(mk("t", "root", "2026-01-01T00:00:00", { kind: "topic" }), tree, nodes), "topic");
  // every answer is a STAGES id
  const ids = new Set(M.STAGES.map((s) => s.id));
  nodes.forEach((n) => assert.ok(ids.has(M.stageOf(n, tree, nodes)), n.id));
});

test("stageOf agrees with pendingDecisions on what needs a decision", () => {
  const nodes = [
    rootNode(), q("q1"), opt("a", "q1"), q("q2"), opt("b", "q2", "chosen"), q("q3"), q("q4", "a"), opt("e", "q4", "parked"),
  ];
  const tree = M.buildTree(nodes);
  const needs = nodes.filter((n) => M.stageOf(n, tree, nodes) === "needs-decision").map((n) => n.id);
  assert.deepEqual(needs.sort(), M.pendingDecisions(tree, nodes).slice().sort());
});

test("stageOf survives cycles, orphans, ids like constructor and odd input", () => {
  const nodes = [
    rootNode(),
    q("constructor"), opt("__proto__", "constructor"), q("toString"), opt("hasOwnProperty", "toString", "chosen"),
    q("valueOf"),
    opt("lost-parent", "nowhere"), // an orphan
    q("cyc-a", "cyc-b"), opt("cyc-b", "cyc-a"), // a cycle: one of them is put under the root
  ];
  const tree = M.buildTree(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  assert.equal(M.stageOf(byId.get("constructor"), tree, nodes), "needs-decision");
  assert.equal(M.stageOf(byId.get("__proto__"), tree, nodes), "not-started");
  assert.equal(M.stageOf(byId.get("toString"), tree, nodes), "decided");
  assert.equal(M.stageOf(byId.get("valueOf"), tree, nodes), "not-started");
  assert.equal(M.stageOf(byId.get("lost-parent"), tree, nodes), "not-started");
  assert.equal(M.stageOf(byId.get("cyc-a"), tree, nodes), "needs-decision");
  assert.equal(M.stageOf(byId.get("cyc-b"), tree, nodes), "not-started");
  // a hand-made tree with a loop and a child the nodes do not have
  const loopy = { root: "root", children: { root: ["qa"], qa: ["x", "ghost"], x: ["qa"] } };
  const loopNodes = [rootNode(), q("qa"), opt("x", "qa")];
  assert.equal(M.stageOf(loopNodes[1], loopy, loopNodes), "needs-decision");
  const onlyGhosts = { root: "root", children: { root: ["qa"], qa: ["ghost"] } };
  assert.equal(M.stageOf(q("qa"), onlyGhosts, [rootNode(), q("qa")]), "not-started");
  // inherited members are not fields, children or nodes
  const sneaky = Object.create({ kind: "topic", status: "chosen" });
  assert.equal(M.stageOf({ id: "x", fields: sneaky }, tree, nodes), "not-started");
  for (const [n, t, ns] of [[null, tree, nodes], [undefined, null, null], [{}, undefined, undefined], [{ id: "x" }, {}, []],
    [q("zz"), null, null], [q("zz"), tree, null], [opt("zz", "root", "chosen"), null, undefined]]) {
    assert.ok(M.STAGES.some((s) => s.id === M.stageOf(n, t, ns)));
  }
  assert.equal(M.stageOf(opt("zz", "root", "chosen"), null, undefined), "chosen");
});

test("confidenceOf: only high, medium and low; trimmed, any case; anything else is none", () => {
  const c = (v) => M.confidenceOf({ id: "x", fields: { confidence: v } });
  assert.equal(c("high"), "high");
  assert.equal(c("medium"), "medium");
  assert.equal(c("low"), "low");
  assert.equal(c("  High \t"), "high");
  assert.equal(c("MEDIUM"), "medium");
  for (const bad of ["", "very high", "hi", "med", "none", "0.9", "constructor", "__proto__", "l ow", "high\u00a0x", 3, null, undefined, {}, ["high"]]) {
    assert.equal(c(bad), "none", String(bad));
  }
  assert.equal(M.confidenceOf(null), "none");
  assert.equal(M.confidenceOf({ id: "x" }), "none");
  assert.equal(M.confidenceOf({ id: "x", fields: Object.create({ confidence: "high" }) }), "none");
  assert.deepEqual(M.CONFIDENCES.map((x) => x.id), ["high", "medium", "low", "none"]);
});

test("unseenIds: nothing on a first visit, then only ids not seen yet; deleted ids are ignored", () => {
  assert.deepEqual(M.unseenIds(["root", "a", "b"], [], true), []);
  assert.deepEqual(M.unseenIds(["root", "a", "b"], null, true), []);
  assert.deepEqual(M.unseenIds(["root", "a", "b", "c"], ["root", "a", "gone"], false), ["b", "c"]);
  assert.deepEqual(M.unseenIds(["root", "a"], new Set(["root", "a"]), false), []);
  assert.deepEqual(M.unseenIds(["a", "a", "constructor", "__proto__"], ["toString"], false), ["a", "constructor", "__proto__"]);
  assert.deepEqual(M.unseenIds([], ["a"], false), []);
  assert.deepEqual(M.unseenIds(null, null, false), []);
  assert.deepEqual(M.unseenIds(["a", 3, null, "b"], ["b"], false), ["a"]);
});

test("parseSeen reads only a JSON array of strings; anything else is null (treated as a first visit)", () => {
  assert.deepEqual(M.parseSeen('["root","a"]'), ["root", "a"]);
  assert.deepEqual(M.parseSeen("[]"), []);
  assert.deepEqual(M.parseSeen('["a", 3, null, "b", {"x":1}]'), ["a", "b"]); // stray entries dropped
  for (const bad of [null, undefined, "", "nope", "{}", '{"0":"a"}', '"a"', "42", "null", "[", 7]) {
    assert.equal(M.parseSeen(bad), null, String(bad));
  }
  const many = JSON.stringify(Array.from({ length: 5000 }, (_, i) => "id-" + i));
  assert.equal(M.parseSeen(many).length, M.SEEN_CAP); // capped on the way in too
});

test("rememberSeen: adds ids once, keeps the newest, drops gone ids first when over the cap", () => {
  assert.deepEqual(M.rememberSeen(["a", "b"], ["c", "a"], ["a", "b", "c"], 10), ["a", "b", "c"]);
  assert.deepEqual(M.rememberSeen([], ["root"], ["root"]), ["root"]);
  // over the cap: ids no longer on the map go first, then the oldest
  assert.deepEqual(M.rememberSeen(["gone1", "a", "gone2", "b"], ["c"], ["a", "b", "c"], 3), ["a", "b", "c"]);
  assert.deepEqual(M.rememberSeen(["a", "b", "c"], ["d"], ["a", "b", "c", "d"], 3), ["b", "c", "d"]);
  const big = Array.from({ length: 3000 }, (_, i) => "id-" + i);
  const kept = M.rememberSeen(big, ["new"], big.concat(["new"]));
  assert.equal(kept.length, M.SEEN_CAP);
  assert.equal(kept[kept.length - 1], "new");
  assert.deepEqual(M.rememberSeen(null, ["a", 5, "a"], null, 10), ["a"]);
});

test("STAGES, CONFIDENCES and MARKS: one table each, unique ids, a label and a plain meaning", () => {
  assert.deepEqual(M.STAGES.map((s) => s.id),
    ["topic", "not-started", "in-progress", "needs-decision", "decided", "chosen", "rejected", "parked"]);
  const marks = M.MARKS.map((m) => m.id);
  for (const needed of ["selected", "focus", "on-path", "incomplete", "review", "new", "changed", "chosen", "rejected",
    "parked", "question", "orphan", "fold", "notes"]) {
    assert.ok(marks.includes(needed), needed);
  }
  for (const [name, table, key] of [["STAGES", M.STAGES, "label"], ["CONFIDENCES", M.CONFIDENCES, "label"], ["MARKS", M.MARKS, "symbol"]]) {
    assert.ok(Array.isArray(table) && Object.isFrozen(table), name);
    assert.equal(new Set(table.map((e) => e.id)).size, table.length, name + " ids are unique");
    for (const e of table) {
      assert.ok(Object.isFrozen(e), name + " " + e.id);
      assert.match(e.id, /^[a-z]+(-[a-z]+)*$/, name);
      assert.ok(typeof e[key] === "string" && e[key].length >= 1 && e[key].length <= 40, name + " " + e.id + " " + key);
      assert.ok(typeof e.meaning === "string" && e.meaning.length >= 12 && e.meaning.length <= 140, name + " " + e.id + " meaning");
      assert.match(e.meaning, /^[A-Z].*[.]$/, name + " " + e.id + ": a sentence");
    }
  }
});

test("HELP: plain-language entries for every term the app shows, consistent with the skill", () => {
  const byTitle = new Map(M.HELP.map((e) => [e.title, e.text]));
  for (const title of ["Focus", "Work log", "History", "Stage", "Confidence", "NEW", "Review", "Proposed options"]) {
    assert.ok(byTitle.has(title), title);
    const text = byTitle.get(title);
    const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
    assert.ok(sentences.length >= 1 && sentences.length <= 3, title + ": 1-3 sentences");
    assert.ok(text.length <= 320, title);
  }
  assert.match(byTitle.get("Focus"), /working on now/);
  assert.match(byTitle.get("Focus"), /saved on your computer, not in the project/);
  assert.match(byTitle.get("Work log"), /fresh chat/);
  assert.match(byTitle.get("History"), /not (in|shared in) the exported page/);
  assert.match(byTitle.get("History"), /git commit/);
  assert.match(byTitle.get("History"), /log command writes it/);
  assert.match(byTitle.get("History"), /under the idea's editor \(History\) when the app runs from a server/);
  assert.match(byTitle.get("Confidence"), /only you/i);
  assert.match(byTitle.get("Confidence"), /Claude never sets it/);
  assert.match(byTitle.get("Proposed options"), /Added to map:/);
  assert.match(byTitle.get("NEW"), /not opened it yet/);
  assert.equal(new Set(M.HELP.map((e) => e.title)).size, M.HELP.length);
  assert.ok(Object.isFrozen(M.HELP));
});

test("card geometry: the constants ui.js draws with keep their spec values and their relations", () => {
  // the design spec's numbers (docs/superpowers/specs/2026-11-28-ideamap-v3-design.md, "Card sizes")
  assert.equal(M.CARD_TITLES.h, 44);
  assert.equal(M.CARD_SUMMARY.h, 72);
  assert.equal(M.NODE_SIZE[0], 82);
  assert.equal(M.MIN_GAP, 10);
  assert.equal(M.TITLE_LINES, 2);
  assert.equal(M.PEEK.maxK, 1.3);
  assert.equal(M.PEEK.maxShare, 0.6);
  // the relations the drawing relies on, whatever the numbers become
  assert.ok(M.CARD_TITLES.h < M.CARD_SUMMARY.h, "titles-level cards are shorter");
  assert.ok(M.CARD_SUMMARY.h + M.MIN_GAP <= M.NODE_SIZE[0], "the tallest card leaves a gap between siblings");
  assert.ok(M.TITLE_LINES >= 2, "titles wrap to two lines");
  assert.equal(M.CARD_TITLES.summaryRows, 0);
  assert.ok(M.CARD_SUMMARY.summaryRows >= 1);
  assert.ok(M.CARD_TITLES.h >= M.TITLE_LINES * M.TITLE_STEP + 8, "two title lines fit the small card");
  assert.ok(M.CARD_SUMMARY.h >= M.TITLE_LINES * M.TITLE_STEP + M.ROWS_GAP + M.CARD_SUMMARY.summaryRows * M.SUMMARY_STEP + 8,
    "titles and summary fit the tall card");
  assert.ok(M.NODE_SIZE[1] > M.CARD_W + 20, "depth step wider than a card plus its fold toggle");
  assert.ok(M.PEEK.minK >= 0.5 && M.PEEK.minK <= 1 && M.PEEK.maxK >= 1 && M.PEEK.maxK <= 1.5, "peek size between 100% and 150%");
  assert.ok(M.PEEK.maxShare > 0.2 && M.PEEK.maxShare <= 0.8, "peek takes a sane share of the map");
  assert.ok(M.PEEK.minWidth > 0 && M.PEEK.minWidth <= M.PEEK.width && M.PEEK.width >= M.CARD_W);
  assert.ok(M.PEEK.titleLines >= M.TITLE_LINES && M.PEEK.summaryLines >= M.CARD_SUMMARY.summaryRows);
  for (const o of [M.NODE_SIZE, M.CARD_TITLES, M.CARD_SUMMARY, M.PEEK]) assert.ok(Object.isFrozen(o));
});

/* -- v3 fix round 1: one rule for pending decisions, words beside every colour, seen lists merged -- */

const PENDING_CASES = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "fixtures", "pending_cases.json"), "utf8"));

function pendingNodes(c) {
  return c.nodes.map((n) => ({ id: n.id, fields: { title: n.id, parent: n.parent, kind: n.kind, status: n.status, created: n.created }, details: "", notes: "" }));
}

test("pendingDecisions and stageOf agree with the shared pending cases (the file Python's lint passes)", () => {
  assert.ok(PENDING_CASES.length >= 12);
  for (const c of PENDING_CASES) {
    const nodes = pendingNodes(c);
    const tree = M.buildTree(nodes);
    assert.deepEqual(M.pendingDecisions(tree, nodes).slice().sort(), c.pending, c.name);
    const needs = nodes.filter((n) => M.stageOf(n, tree, nodes) === "needs-decision").map((n) => n.id).sort();
    assert.deepEqual(needs, c.pending, c.name + " (stageOf)");
    const queue = M.reviewQueue(nodes, tree, {});
    assert.deepEqual(queue.pending.slice().sort(), c.pending, c.name + " (reviewQueue)");
  }
});

// A small seeded generator (mulberry32), so a failure can be replayed.
function rng(seed) {
  return () => {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

test("differential: JS pendingDecisions == Python lint's decision pending == stageOf needs-decision (3,000 random trees)", (t) => {
  const python = process.env.IDEAMAP_PYTHON || "python3";
  try { execFileSync(python, ["-c", "pass"]); } catch (e) { t.skip("no python3"); return; }
  const r = rng(20261128);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const ids = ["root", "a", "b", "c", "d", "e", "f", "g", "constructor", "__proto__", "toString"];
  const trees = [];
  for (let i = 0; i < 3000; i++) {
    const size = 2 + Math.floor(r() * 9);
    const chosen = ["root"].concat(ids.slice(1).sort(() => r() - 0.5).slice(0, size - 1));
    const nodes = chosen.map((id) => ({
      id, title: id, parent: id === "root" ? "" : pick(chosen.concat(["nowhere", ""])),
      kind: id === "root" ? pick(["topic", "topic", "question"]) : pick(["question", "option", "option", ""]),
      status: pick(["open", "open", "chosen", "rejected", "parked", "", "Chosen"]),
      created: "2026-01-01T00:00:0" + Math.floor(r() * 3),
    }));
    trees.push(nodes);
  }
  const script = [
    "import json, sys",
    "sys.path.insert(0, sys.argv[1])",
    "from ideamap_lib.card import lint_lines",
    "from ideamap_lib.nodes import Node",
    "out = []",
    "for tree in json.load(sys.stdin):",
    "    nodes = [Node(n['id'], {k: n[k] for k in ('title', 'parent', 'kind', 'status', 'created')}) for n in tree]",
    "    out.append(sorted(l[2:].split(': ', 1)[0] for l in lint_lines(nodes) if l.endswith('decision pending (no chosen option)')))",
    "print(json.dumps(out))",
  ].join("\n");
  const appDir = path.join(__dirname, "..", "..", "skills", "ideamap", "app");
  const py = JSON.parse(execFileSync(python, ["-I", "-c", script, appDir], { input: JSON.stringify(trees), encoding: "utf8", maxBuffer: 1 << 26 }));
  let nonEmpty = 0;
  trees.forEach((tree, i) => {
    const nodes = tree.map((n) => ({ id: n.id, fields: { title: n.title, parent: n.parent, kind: n.kind, status: n.status, created: n.created }, details: "", notes: "" }));
    const built = M.buildTree(nodes);
    const js = M.pendingDecisions(built, nodes).slice().sort();
    const stage = nodes.filter((n) => {
      const s = M.stageOf(n, built, nodes);
      // the root is always the topic on the map, even when its file says question
      return s === "needs-decision" || (n.id === "root" && js.includes("root"));
    }).map((n) => n.id).sort();
    assert.deepEqual(js, py[i], "tree " + i + " (JS vs Python)");
    assert.deepEqual(stage, js, "tree " + i + " (stageOf vs pendingDecisions)");
    if (js.length) nonEmpty++;
  });
  assert.ok(nonEmpty > 300, "the random trees exercise the rule: " + nonEmpty);
});

test("cardFacts and cardDescription: stage, confidence and NEW in words for the tooltip and the screen reader", () => {
  assert.equal(M.cardFacts("in-progress", "low", false), "Stage: In progress · Confidence: Low");
  assert.equal(M.cardFacts("needs-decision", "none", true), "Stage: Needs a decision · Confidence: Not set · NEW (not opened yet)");
  assert.equal(M.cardFacts("bogus", "bogus", false), "Stage: Not started · Confidence: Not set");
  assert.equal(M.cardFacts("topic", "high", false), "Stage: Topic"); // the topic is never coloured by confidence
  const node = { id: "x-1", fields: { title: "  A \n title\twith  spaces " } };
  assert.equal(M.cardDescription(node, "chosen", "high", true),
    "A title with spaces. Stage: Chosen · Confidence: High · NEW (not opened yet)");
  assert.equal(M.cardDescription({ id: "x-1", fields: {} }, "parked", "medium", false),
    "x-1. Stage: Parked · Confidence: Medium");
  assert.equal(M.cardDescription(null, "not-started", "none", false), "Stage: Not started · Confidence: Not set");
  // a title that already ends a sentence gets no extra full stop
  assert.equal(M.cardDescription({ id: "q", fields: { title: "Which one?" } }, "needs-decision", "none", false),
    "Which one? Stage: Needs a decision · Confidence: Not set");
  assert.equal(M.cardDescription({ id: "q", fields: { title: "Done." } }, "chosen", "low", false), "Done. Stage: Chosen · Confidence: Low");
  assert.equal(M.cardDescription({ id: "q", fields: { title: "Long…" } }, "chosen", "low", false), "Long… Stage: Chosen · Confidence: Low");
  assert.equal(M.cardDescription({ id: "constructor", fields: Object.create({ title: "inherited" }) }, "topic", "none", false),
    "constructor. Stage: Topic");
});

test("mergeSeen: another tab's ids are kept, each once, capped like rememberSeen", () => {
  assert.deepEqual(M.mergeSeen(["a", "b"], ["b", "c"], ["a", "b", "c"]), ["a", "b", "c"]);
  assert.deepEqual(M.mergeSeen(null, ["a"], ["a"]), ["a"]);
  assert.deepEqual(M.mergeSeen(["x"], null, ["x"]), ["x"]);
  assert.deepEqual(M.mergeSeen(["gone", "a"], ["b", "c"], ["a", "b", "c"], 3), ["a", "b", "c"]);
  const big = Array.from({ length: 2500 }, (_, i) => "id-" + i);
  assert.equal(M.mergeSeen(big, ["z"], big.concat(["z"])).length, M.SEEN_CAP);
});

test("MARKS: the selected peek is described as it is drawn; the non-colour cues are explained", () => {
  const byId = new Map(M.MARKS.map((m) => [m.id, m]));
  assert.match(byId.get("selected").meaning, /up to three lines of title and five of summary/);
  assert.match(byId.get("confidence-level").meaning, /one filled bar is low, two medium, three high/i);
  assert.match(byId.get("in-progress").meaning, /in progress/i);
});

/* -- the editor's section boxes: splitDetails / joinDetails (byte-exact), trimParts, workLogIndex, appendWorkLog -- */

// A seeded PRNG (mulberry32), so a fuzz failure is reproducible from its seed.
function prng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SPLIT_CORPUS = [
  "",
  "just a preamble, no headings",
  "preamble\nover two lines\n",
  "### Hypothesis\n",
  "### Hypothesis",
  "### Hypothesis\nA.\n### For / Against\nB.\n### Cheapest test\nC.",
  "### Hypothesis\r\nA.\r\n\r\n### For / Against\r\nB.\r\n",
  "### A\nx\r\n### B\ry\r### C\r\nz\n",
  "intro\n\n### A\nbody\n",
  "### Same\none\n### Same\ntwo\n### Same\n",
  "### Unknown heading\nx\n### Work log\nTried: y.\n",
  "```\n### not a heading\n```\n### Real\nbody\n",
  "### Real\n```js\n### fenced\n## Notes inside a fence\n#### four\n```\nafter\n",
  "#### four hashes\n## two hashes\n###no space\n ### leading space\n\t### tab first\n",
  "### Heading with trailing spaces   \nbody\t\twith tabs\n",
  "### Tab\theading\n\tindented body\n",
  "body\n### Last line heading without newline",
  "### \n### \t\n###  double space\n",
  "\n\n\n### A\n\n\n",
  "\r\n### CRLF only\r\n",
  "\r",
  "\r### lone CR\r",
  "  ```\n### fenced by an indented fence\n  ```\n### Out\n",
  "```\n### never closed\n### still fenced\n",
  "### State of play\nTried: old heading.\n",
  "### Work log\n\n### Work log\nsecond\n",
];

function assertRoundTrip(x, label) {
  const parts = M.splitDetails(x);
  assert.equal(typeof parts.preamble, "string", label);
  assert.ok(Array.isArray(parts.sections), label);
  assert.equal(M.joinDetails(parts), x, label);
  return parts;
}

test("splitDetails/joinDetails: exported", () => {
  for (const name of ["splitDetails", "joinDetails", "trimParts", "workLogIndex", "appendWorkLog"]) {
    assert.equal(typeof M[name], "function", name);
  }
});

test("splitDetails/joinDetails: the fixed corpus round-trips byte for byte", () => {
  SPLIT_CORPUS.forEach((x, i) => assertRoundTrip(x, "corpus " + i + " " + JSON.stringify(x)));
  // and a 1 MB details text with sections, CRLF and fences
  const unit = "### Section\r\nline one\nline two with ### inside\n```\n### fenced\n```\n\n";
  const big = "preamble\n" + unit.repeat(Math.ceil((1 << 20) / unit.length));
  assert.ok(big.length >= 1 << 20);
  const parts = assertRoundTrip(big, "1 MB");
  assert.equal(parts.sections.length, Math.ceil((1 << 20) / unit.length));
});

test("splitDetails: only '### ' lines outside fences are headings; text, order and line endings are kept", () => {
  assert.deepEqual(M.splitDetails(""), { preamble: "", sections: [] });
  assert.deepEqual(M.splitDetails(undefined), { preamble: "", sections: [] });
  const p = M.splitDetails("intro\r\n### Hypothesis  \r\nA.\n\n### Same\nx\n### Same\n```\n### f\n```\n#### four\n## two\n### Last");
  assert.equal(p.preamble, "intro\r\n");
  assert.deepEqual(p.sections.map((s) => s.heading), ["Hypothesis", "Same", "Same", "Last"]);
  assert.deepEqual(p.sections.map((s) => s.raw), ["### Hypothesis  \r\n", "### Same\n", "### Same\n", "### Last"]);
  assert.deepEqual(p.sections.map((s) => s.body), ["A.\n\n", "x\n", "```\n### f\n```\n#### four\n## two\n", ""]);
  // a lone CR ends a line, as it does for sectionsOf and the server
  assert.deepEqual(M.splitDetails("a\r### B\rb").sections.map((s) => [s.raw, s.body]), [["### B\r", "b"]]);
  // no section is ever a Notes heading: "## Notes" is body text (the store refuses it on save)
  assert.deepEqual(M.splitDetails("### A\n## Notes\n").sections.map((s) => s.body), ["## Notes\n"]);
});

test("splitDetails agrees with sectionsOf (headings and stripped bodies) on the corpus and the fuzz", () => {
  const check = (x, label) => {
    const mine = M.splitDetails(x).sections.map((s) => ({
      heading: s.heading,
      body: s.body.replace(/\r\n?/g, "\n").replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "")
    }));
    assert.deepEqual(mine, M.sectionsOf(x), label);
  };
  SPLIT_CORPUS.forEach((x, i) => check(x, "corpus " + i));
  const rand = prng(7);
  const alphabet = ["### ", "###", "#### ", "## ", "```", "\n", "\r\n", "\r", " ", "\t", "a", "Work log", "b c"];
  for (let i = 0; i < 2000; i++) {
    let x = "";
    const n = Math.floor(rand() * 30);
    for (let j = 0; j < n; j++) x += alphabet[Math.floor(rand() * alphabet.length)];
    check(x, "fuzz " + i + " " + JSON.stringify(x));
  }
});

test("splitDetails/joinDetails: a seeded fuzz of 5,000 strings round-trips byte for byte", () => {
  const alphabet = ["### ", "###", "#### ", "## ", "## Notes", "```", "```js", "~~~", "\n", "\r\n", "\r", "\n\n",
    " ", "  ", "\t", "a", "Work log", "State of play", "Hypothesis", "x y", "é", "\u{1F600}", "#"];
  for (const seed of [1, 2, 3, 4, 5]) {
    const rand = prng(seed);
    for (let i = 0; i < 1000; i++) {
      let x = "";
      const n = Math.floor(rand() * 40);
      for (let j = 0; j < n; j++) x += alphabet[Math.floor(rand() * alphabet.length)];
      const parts = assertRoundTrip(x, "seed " + seed + " #" + i + " " + JSON.stringify(x));
      // the parts are the text, cut: nothing added, nothing lost
      assert.equal(parts.preamble + parts.sections.map((s) => s.raw + s.body).join(""), x);
      for (const s of parts.sections) assert.ok(s.raw.startsWith("### "), JSON.stringify(x));
    }
  }
});

test("joinDetails: edited parts compose with the original headings; a new or edited part never fuses lines", () => {
  const parts = M.splitDetails("intro\n### Hypothesis  \r\nold\n\n### Cheapest test\nC.");
  parts.sections[0].body = "new text\n\n";
  assert.equal(M.joinDetails(parts), "intro\n### Hypothesis  \r\nnew text\n\n### Cheapest test\nC.");
  // an emptied box keeps its heading with an empty body
  parts.sections[1].body = "";
  assert.equal(M.joinDetails(parts), "intro\n### Hypothesis  \r\nnew text\n\n### Cheapest test\n");
  // a heading that was the last line (no line ending) gets one when a body is typed under it
  const last = M.splitDetails("x\n### Work log");
  last.sections[0].body = "Tried: y.";
  assert.equal(M.joinDetails(last), "x\n### Work log\nTried: y.");
  // a preamble or body edited to end without a line ending is not glued to the next heading
  const glued = M.splitDetails("pre\n### A\nbody\n### B\n");
  glued.preamble = "pre edited";
  glued.sections[0].body = "no newline";
  assert.equal(M.joinDetails(glued), "pre edited\n### A\nno newline\n### B\n");
  // a section without `raw` (made by the caller) is written as "### <heading>"
  assert.equal(M.joinDetails({ preamble: "", sections: [{ heading: "Work log", body: "Tried: z." }] }), "### Work log\nTried: z.");
  assert.equal(M.joinDetails({ preamble: "p", sections: [{ heading: "Work log", body: "" }] }), "p\n### Work log\n");
  assert.equal(M.joinDetails(null), "");
});

test("trimParts: lead + text + trail is the body; only whole blank lines lead, and the box shows the text", () => {
  const cases = [
    ["", ["", "", ""]],
    ["A.\n\n", ["", "A.", "\n\n"]],
    ["\n\nA.\nB.  \n\n", ["\n\n", "A.\nB.", "  \n\n"]],
    ["  indented code\n", ["", "  indented code", "\n"]],
    [" \t\n  x", [" \t\n", "  x", ""]],
    ["\r\n\r\nA\r\n", ["\r\n\r\n", "A", "\r\n"]],
    ["\n \n", ["\n \n", "", ""]],
    ["   ", ["", "", "   "]],
  ];
  for (const [body, [lead, text, trail]] of cases) {
    assert.deepEqual(M.trimParts(body), { lead, text, trail }, JSON.stringify(body));
  }
  const rand = prng(11);
  const alphabet = ["\n", "\r\n", "\r", " ", "\t", "a", "b c", "#"];
  for (let i = 0; i < 2000; i++) {
    let x = "";
    const n = Math.floor(rand() * 20);
    for (let j = 0; j < n; j++) x += alphabet[Math.floor(rand() * alphabet.length)];
    const t = M.trimParts(x);
    assert.equal(t.lead + t.text + t.trail, x, JSON.stringify(x));
  }
});

test("workLogIndex: the first non-blank Work log or State of play section, else the first such section, else -1", () => {
  const idx = (d) => M.workLogIndex(M.splitDetails(d).sections);
  assert.equal(idx(""), -1);
  assert.equal(idx("### Hypothesis\nx\n"), -1);
  assert.equal(idx("### Hypothesis\nx\n### Work log\nTried.\n"), 1);
  assert.equal(idx("### State of play\nTried.\n"), 0);
  assert.equal(idx("### work LOG  \nTried.\n"), 0);
  assert.equal(idx("### Work log\n\n### State of play\nTried.\n"), 1); // first non-blank wins, as workLogOf
  assert.equal(idx("### Work log\n\n### Hypothesis\nx\n"), 0);       // a blank one is still the box
  assert.equal(idx("```\n### Work log\n```\n"), -1);
  // the box shows exactly what workLogOf reads, for the shared fixture
  for (const c of WORKLOG_CASES) {
    const sections = M.splitDetails(c.details).sections;
    const at = M.workLogIndex(sections);
    const shown = at < 0 ? "" : M.sectionsOf(c.details)[at].body;
    assert.equal(shown, c.body || "", c.name);
  }
});

test("appendWorkLog: an untouched or blank box adds nothing; typed text adds '### Work log' at the end", () => {
  assert.equal(M.appendWorkLog("### Hypothesis\nA.", ""), "### Hypothesis\nA.");
  assert.equal(M.appendWorkLog("### Hypothesis\nA.", "  \n\t"), "### Hypothesis\nA.");
  assert.equal(M.appendWorkLog("", "Tried: x."), "### Work log\nTried: x.");
  assert.equal(M.appendWorkLog("### Hypothesis\nA.", "Tried: x."), "### Hypothesis\nA.\n\n### Work log\nTried: x.");
  assert.equal(M.appendWorkLog("### Hypothesis\nA.\n", "Tried: x."), "### Hypothesis\nA.\n\n### Work log\nTried: x.");
  assert.equal(M.appendWorkLog("### Hypothesis\nA.\n\n", "Tried: x."), "### Hypothesis\nA.\n\n### Work log\nTried: x.");
  assert.equal(M.appendWorkLog("### Hypothesis\r\nA.\r\n\r\n", "T"), "### Hypothesis\r\nA.\r\n\r\n### Work log\nT");
  assert.equal(M.WORK_LOG, "Work log");
  // the appended section is the Work log the map, the card and the box read
  const out = M.appendWorkLog("free text\n### Cheapest test\nC.", "Tried: x.\nNext: y.");
  assert.equal(M.workLogOf(out), "Tried: x.\nNext: y.");
  const parts = M.splitDetails(out);
  assert.equal(M.workLogIndex(parts.sections), parts.sections.length - 1);
});

test("SECTION_HINTS: one short plain sentence for every template heading, and the Work log hint", () => {
  const headings = ["Hypothesis", "For / Against", "Cheapest test", "Decision needed", "Criteria", "Recommendation",
    "Problem", "Constraints", "Solved when"];
  assert.ok(Object.isFrozen(M.SECTION_HINTS));
  for (const heading of headings) {
    const hint = M.sectionHint(heading);
    assert.ok(typeof hint === "string" && hint.length >= 8 && hint.length <= 80, heading);
    assert.match(hint, /^[A-Z][^.]*\.$/, heading + ": one sentence");
  }
  assert.equal(M.sectionHint("  hypothesis "), M.sectionHint("Hypothesis")); // as headingKey matches
  assert.equal(M.sectionHint("Work log"), "A short summary of what was tried, learned and what is next. Claude keeps it current.");
  assert.equal(M.sectionHint("State of play"), M.sectionHint("Work log"));
  assert.equal(M.sectionHint("Something else"), "");
  assert.equal(M.sectionHint("constructor"), "");
  assert.equal(M.sectionHint("__proto__"), "");
});

/* -- fix round 1: mergeDetails (Keep mine, section by section), endsInOpenFence, the saved Work log -- */

const sec = (heading, body) => "### " + heading + "\n" + body + "\n\n";
const bodies = (text) => M.splitDetails(text).sections.map((s) => [s.heading, s.body.replace(/\s+$/, "")]);

test("mergeDetails/mergeDetailsReport/endsInOpenFence: exported", () => {
  for (const name of ["mergeDetails", "mergeDetailsReport", "endsInOpenFence"]) assert.equal(typeof M[name], "function", name);
});

test("mergeDetails: the exact properties (nothing changed, only one side changed)", () => {
  const samples = SPLIT_CORPUS.concat([sec("Hypothesis", "H.") + sec("Work log", "Tried: a.")]);
  for (const x of samples) assert.equal(M.mergeDetails(x, x, x), x, JSON.stringify(x));
  for (const b of samples) for (const t of samples) {
    assert.equal(M.mergeDetails(b, b, t), t, "user changed nothing -> theirs");
    assert.equal(M.mergeDetails(b, t, b), t, "disk unchanged -> mine");
  }
});

test("mergeDetails: Keep mine keeps the file's change to a section the user did not edit (the reviewer's case)", () => {
  const base = sec("Hypothesis", "H.") + sec("State of play", "Tried: a.");
  const mine = sec("Hypothesis", "H, edited by me.") + sec("State of play", "Tried: a.");
  const theirs = sec("Hypothesis", "H.") + sec("State of play", "Tried: a.\nLearned: from disk.");
  const r = M.mergeDetailsReport(base, mine, theirs);
  assert.equal(r.text, sec("Hypothesis", "H, edited by me.") + sec("State of play", "Tried: a.\nLearned: from disk."));
  assert.deepEqual(r.overwritten, []);
  assert.equal(M.mergeDetails(base, mine, theirs), r.text);
});

test("mergeDetails: both changed the same section -> mine wins and is reported by its box label", () => {
  const base = "intro\n" + sec("Hypothesis", "H.") + sec("Work log", "Tried: a.") + sec("Cheapest test", "C.");
  const mine = "intro mine\n" + sec("Hypothesis", "mine") + sec("Work log", "Tried: a.") + sec("Cheapest test", "C.");
  const theirs = "intro disk\n" + sec("Hypothesis", "disk") + sec("Work log", "Tried: b.") + sec("Cheapest test", "C.");
  const r = M.mergeDetailsReport(base, mine, theirs);
  assert.equal(r.text, "intro mine\n" + sec("Hypothesis", "mine") + sec("Work log", "Tried: b.") + sec("Cheapest test", "C."));
  assert.deepEqual(r.overwritten, ["Other text", "Hypothesis"]);
  // the same change on both sides is no conflict
  assert.deepEqual(M.mergeDetailsReport(base, mine, mine).overwritten, []);
  // a Work log under its old name is reported as the Work log box
  const lb = sec("State of play", "a"), lm = sec("State of play", "mine"), lt = sec("State of play", "disk");
  assert.deepEqual(M.mergeDetailsReport(lb, lm, lt).overwritten, ["Work log"]);
});

test("mergeDetails: the file's added and deleted sections, the user's added and deleted sections", () => {
  const base = sec("Hypothesis", "H.") + sec("For / Against", "F.") + sec("Cheapest test", "C.");
  // disk deletes a section the user did not touch; disk adds a Work log at the end
  const theirs = sec("Hypothesis", "H.") + sec("Cheapest test", "C.") + sec("Work log", "Tried: disk.");
  const mine = sec("Hypothesis", "mine") + sec("For / Against", "F.") + sec("Cheapest test", "C.");
  assert.equal(M.mergeDetails(base, mine, theirs), sec("Hypothesis", "mine") + sec("Cheapest test", "C.") + sec("Work log", "Tried: disk."));
  // the user deleted a section the disk left alone: deleted; the disk changed one the user deleted: it stays deleted,
  // and is reported as such (fix round 2: `deleted`, not `overwritten`)
  const mineDel = sec("Hypothesis", "H.") + sec("Cheapest test", "C.");
  assert.equal(M.mergeDetails(base, mineDel, base.replace("H.", "H2.")), sec("Hypothesis", "H2.") + sec("Cheapest test", "C."));
  const r = M.mergeDetailsReport(base, mineDel, base.replace("F.", "F2."));
  assert.equal(r.text, sec("Hypothesis", "H.") + sec("Cheapest test", "C."));
  assert.deepEqual(r.overwritten, []);
  assert.deepEqual(r.deleted, ["For / Against"]);
  // the disk deleted a section the user edited: the user's edit is kept, after its predecessor, reported
  const r2 = M.mergeDetailsReport(base, base.replace("F.", "mine F."), sec("Hypothesis", "H.") + sec("Cheapest test", "C2."));
  assert.equal(r2.text, sec("Hypothesis", "H.") + sec("For / Against", "mine F.") + sec("Cheapest test", "C2."));
  assert.deepEqual(r2.overwritten, ["For / Against"]);
  // a section the user added goes after its predecessor in the user's text; the disk's addition stays where the disk put it
  const mineAdd = sec("Hypothesis", "H.") + sec("Recommendation", "new mine") + sec("For / Against", "F.") + sec("Cheapest test", "C.");
  const theirsAdd = sec("Problem", "disk first") + base;
  assert.equal(M.mergeDetails(base, mineAdd, theirsAdd),
    sec("Problem", "disk first") + sec("Hypothesis", "H.") + sec("Recommendation", "new mine") + sec("For / Against", "F.") + sec("Cheapest test", "C."));
  // a Work log the user typed into the new box (appended) survives a disk edit elsewhere
  const appended = M.appendWorkLog(base, "Tried: mine.");
  assert.equal(M.mergeDetails(base, appended, base.replace("C.", "C2.")), M.appendWorkLog(base.replace("C.", "C2."), "Tried: mine."));
  // a repeated heading makes the merge ambiguous (fix round 2, Ruling 12): Keep mine takes the user's details whole
  const dup = sec("Same", "one") + sec("Same", "two");
  const amb = M.mergeDetailsReport(dup, sec("Same", "one") + sec("Same", "mine two"), sec("Same", "disk one") + sec("Same", "two"));
  assert.equal(amb.ambiguous, true);
  assert.equal(amb.text, sec("Same", "one") + sec("Same", "mine two"));
});

test("mergeDetails: 3,000 seeded random section sets: disjoint edits keep both, the same part keeps mine", () => {
  const rand = prng(2026);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const HEADS = ["Hypothesis", "For / Against", "Cheapest test", "Work log", "State of play", "Criteria", "Odd", "Same"];
  const WORDS = ["a", "b c", "```", "#### x", "## y", "line\nbreak", "\r\nx", "  ", "é"];
  const text = () => Array.from({ length: 1 + Math.floor(rand() * 3) }, () => pick(WORDS)).join(" ").replace(/```/g, "`");
  const keyOf = (parts) => { // [key, body] in order, as mergeDetails keys them
    const seen = new Map();
    return parts.sections.map((s) => {
      let k = s.heading.toLowerCase(); if (k === "state of play") k = "work log"; const n = (seen.get(k) || 0) + 1; seen.set(k, n);
      return [k + "#" + n, s.body];
    });
  };
  for (let i = 0; i < 3000; i++) {
    const n = 1 + Math.floor(rand() * 6);
    const heads = Array.from({ length: n }, () => pick(HEADS));
    const pre = rand() < 0.3 ? "pre " + text() + "\n" : "";
    const baseBodies = heads.map(() => text() + "\n\n");
    const join = (bs, preamble) => preamble + heads.map((h, j) => "### " + h + "\n" + bs[j]).join("");
    const base = join(baseBodies, pre);
    const mineBodies = baseBodies.slice();
    const theirBodies = baseBodies.slice();
    const owner = heads.map(() => pick(["none", "mine", "theirs", "both"]));
    owner.forEach((o, j) => {
      if (o === "mine" || o === "both") mineBodies[j] = "mine " + i + "-" + j + "\n\n";
      if (o === "theirs" || o === "both") theirBodies[j] = "theirs " + i + "-" + j + "\n\n";
    });
    const prOwner = pick(["none", "mine", "theirs"]);
    const mine = join(mineBodies, prOwner === "mine" ? "pre mine\n" : pre);
    const theirs = join(theirBodies, prOwner === "theirs" ? "pre theirs\n" : pre);
    const merged = M.mergeDetails(base, mine, theirs);
    const label = "#" + i + " " + JSON.stringify([base, mine, theirs]);
    const unified = heads.map((h) => (h === "State of play" ? "Work log" : h));
    if (new Set(unified).size < unified.length && mine !== base && theirs !== base && mine !== theirs) { // a repeated heading
      assert.equal(M.mergeDetailsReport(base, mine, theirs).ambiguous, true, label);
      assert.equal(merged, mine, label);
      continue;
    }
    const got = keyOf(M.splitDetails(merged)).map((kb) => kb[1]);
    const want = owner.map((o, j) => (o === "theirs" ? theirBodies[j] : mineBodies[j]));
    assert.deepEqual(got, want, label);
    assert.equal(M.splitDetails(merged).preamble, prOwner === "mine" ? "pre mine\n" : prOwner === "theirs" ? "pre theirs\n" : pre, label);
    assert.equal(M.joinDetails(M.splitDetails(merged)), merged, label);
    assert.ok(merged.replace(/\r\n?/g, "\n").split("\n").indexOf("## Notes") < 0, label);
  }
});

test("endsInOpenFence: the fence rule of splitDetails (``` after ASCII blanks; ~~~ does not count)", () => {
  const cases = [
    ["", false],
    ["### A\nbody\n", false],
    ["```\ncode\n", true],
    ["```\ncode\n```\n", false],
    ["```\ncode\n```", false],
    ["  ```\nindented fence, never closed", true],
    ["~~~\nnot a fence here\n", false],
    ["### Hypothesis\nH.\n### Cheapest test\n```js\nlet x;\n", true],
    ["```\n### fenced\n```\n### Real\n```\n", true],
    ["\t```\n", true],
  ];
  for (const [x, open] of cases) assert.equal(M.endsInOpenFence(x), open, JSON.stringify(x));
  // the same answer as splitDetails: a heading added after the text is a heading exactly when no fence is open
  const rand = prng(99);
  const alphabet = ["```", "~~~", "### ", "\n", "\r\n", "\r", " ", "\t", "a", "#"];
  for (let i = 0; i < 3000; i++) {
    let x = "";
    const n = Math.floor(rand() * 25);
    for (let j = 0; j < n; j++) x += alphabet[Math.floor(rand() * alphabet.length)];
    const last = M.splitDetails(x + "\n### Probe\n").sections.slice(-1)[0];
    assert.equal(M.endsInOpenFence(x), !(last && last.raw === "### Probe\n"), JSON.stringify(x));
  }
});

test("a saved new Work log is a section: emptying its box keeps the heading", () => {
  const saved = M.appendWorkLog("### Hypothesis\nH.", "Tried: x.");
  const parts = M.splitDetails(saved);
  const at = M.workLogIndex(parts.sections);
  assert.equal(at, parts.sections.length - 1);
  parts.sections[at].body = "";
  assert.equal(M.joinDetails(parts), "### Hypothesis\nH.\n\n### Work log\n");
});

/* -- fix round 2: trailing blanks are no change, one key for the Work log, repeated headings are ambiguous -- */

test("mergeDetails: trailing line endings are not a user change (the new Work log box appends after the last part)", () => {
  // the reviewer's probes: inputs arrive without trailing newlines (bodyText), appendWorkLog adds "\n\n" to the last part
  const b1 = "### Hypothesis\nH.";
  const r1 = M.mergeDetailsReport(b1, M.appendWorkLog(b1, "Tried: x."), "### Hypothesis\nH2.");
  assert.equal(r1.text, "### Hypothesis\nH2.\n\n### Work log\nTried: x.");
  assert.deepEqual(r1.overwritten, []);
  const b2 = "### A\na\n\n### B\nb";
  assert.equal(M.mergeDetails(b2, M.appendWorkLog(b2, "T."), "### A\na"), "### A\na\n\n### Work log\nT.");
  assert.equal(M.mergeDetails("Just text.", M.appendWorkLog("Just text.", "T."), "Just text, edited on disk."),
    "Just text, edited on disk.\n\n### Work log\nT.");
  // CRLF against LF and trailing blanks on one side only are no change either; the output keeps the chosen side's bytes
  assert.equal(M.mergeDetails("### A\na\n\n### B\nb\n", "### A\nmine\n\n### B\nb\n", "### A\r\na\r\n\r\n### B\r\nb2\r\n"),
    "### A\r\nmine\n\n### B\r\nb2\r\n"); // the heading line the user left alone is the file's (CRLF), the body the user's
  assert.equal(M.mergeDetails("### A\na\n\n### B\nb\n", "### A\na \n\n### B\nb\n", "### A\na2\n\n### B\nb\n"), "### A\na2\n\n### B\nb\n");
});

test("appendWorkLog changes the earlier parts only by trailing line endings (so a merge never sees a user change there)", () => {
  const norm = (x) => x.replace(/\r\n?/g, "\n").replace(/[ \t\n]+$/, "");
  const rand = prng(5150);
  const alphabet = ["### A", "### B", "\n", "\r\n", "text", " ", "```", "\n\n", "pre"];
  for (let i = 0; i < 3000; i++) {
    let x = "";
    const n = Math.floor(rand() * 12);
    for (let j = 0; j < n; j++) x += alphabet[Math.floor(rand() * alphabet.length)];
    if (M.endsInOpenFence(x)) continue; // the editor never appends there
    const before = M.splitDetails(x);
    const after = M.splitDetails(M.appendWorkLog(x, "Tried: y."));
    const label = JSON.stringify(x);
    assert.equal(norm(after.preamble), norm(before.preamble), label);
    before.sections.forEach((s, k) => {
      assert.equal(norm(after.sections[k].raw), norm(s.raw), label); // a last heading line gains its line ending
      assert.equal(norm(after.sections[k].body), norm(s.body), label);
    });
    assert.equal(after.sections.length, before.sections.length + 1, label);
  }
});

test("mergeDetails: State of play and Work log are one key; heading and body merge separately", () => {
  const b = "### H\nh\n\n### State of play\nold";
  const r = M.mergeDetailsReport(b, "### H\nh\n\n### State of play\nold, mine", "### H\nh\n\n### Work log\nold, disk");
  assert.equal(r.text, "### H\nh\n\n### Work log\nold, mine"); // the disk's rename and the user's body
  assert.deepEqual(r.overwritten, ["Work log"]);
  assert.equal(M.mergeDetails(b, "### H\nmine\n\n### State of play\nold", "### H\nh\n\n### Work log\nold"),
    "### H\nmine\n\n### Work log\nold");
  // the user renamed it (raw mode) and the disk edited the body: both survive
  assert.equal(M.mergeDetails(b, "### H\nh\n\n### Work log\nold", "### H\nh\n\n### State of play\nnew from disk"),
    "### H\nh\n\n### Work log\nnew from disk");
  // a side with both headings repeats the key: ambiguous
  assert.equal(M.mergeDetailsReport(b, b + "\n\n### Work log\nx", "### H\nh2\n\n### State of play\nold").ambiguous, true);
});

test("mergeDetails: a heading repeated on any side is ambiguous: the user's details, whole", () => {
  const cases = [
    ["### Same\none\n\n### Same\ntwo\n", "### Same\none\n\n### Same\nmine two\n", "### Same\nnew\n\n### Same\none\n\n### Same\ntwo\n"],
    ["### Same\none\n\n### Same\ntwo\n", "### Same\none\n\n### Same\nmine two\n", "### Same\ntwo\n"],
    ["### A\na\n", "### A\nmine\n", "### A\na\n\n### A\ndisk dup\n"],
    ["### A\na\n", "### A\na\n\n### A\nmine dup\n", "### A\ndisk\n"],
  ];
  for (const [b, m, t] of cases) {
    const r = M.mergeDetailsReport(b, m, t);
    assert.equal(r.ambiguous, true, JSON.stringify([b, m, t]));
    assert.equal(r.text, m);
    assert.deepEqual(r.overwritten, []);
  }
  // only one side changed: no merge is needed, so it is never ambiguous
  const [b, m] = cases[0];
  assert.equal(M.mergeDetailsReport(b, b, m).ambiguous, false);
  assert.equal(M.mergeDetailsReport(b, m, b).ambiguous, false);
  assert.equal(M.mergeDetailsReport(b, b, m).text, m);
});

test("mergeDetails: a part the user added mid-text keeps its blank line; a reorder by the user is followed", () => {
  assert.equal(M.mergeDetails("### X\nx", "### X\nx\n\n### A\na", "### X\nx\n\n### B\nb"), "### X\nx\n\n### A\na\n\n### B\nb");
  // an added part first in the user's text goes before its successor
  assert.equal(M.mergeDetails("### B\nb", "### A\na\n\n### B\nb", "### B\nb2"), "### A\na\n\n### B\nb2");
  // the user reordered (and edited A); the disk edited B: the user's order, both edits
  const base = sec("A", "a") + sec("B", "b") + sec("C", "c");
  const mine = sec("C", "c") + sec("A", "mine a") + sec("B", "b");
  const theirs = sec("A", "a") + sec("B", "disk b") + sec("C", "c");
  assert.equal(M.mergeDetails(base, mine, theirs), sec("C", "c") + sec("A", "mine a") + sec("B", "disk b"));
  // the disk reordered, the user edited: the disk's order
  assert.equal(M.mergeDetails(base, sec("A", "mine") + sec("B", "b") + sec("C", "c"), sec("B", "b") + sec("C", "c") + sec("A", "a")),
    sec("B", "b") + sec("C", "c") + sec("A", "mine"));
});

test("mergeDetails: an unchanged file gives back the user's exact text (whitespace-only and reorder edits included)", () => {
  // without the t === b short-circuit these would lose the user's whitespace edit or order
  assert.equal(M.mergeDetails("### A\na\n", "### A\na  \n", "### A\na\n"), "### A\na  \n");
  assert.equal(M.mergeDetails("### A \na\n", "### A\na\n", "### A \na\n"), "### A\na\n");
  const base = sec("A", "a") + sec("B", "b");
  assert.equal(M.mergeDetails(base, sec("B", "b") + "### A\na", base), sec("B", "b") + "### A\na");
  assert.equal(M.mergeDetails("x\n", "x\n\n\n", "x\n"), "x\n\n\n");
});

test("mergeDetails: the reviewer's probes as regression cases", () => {
  const r = (b, m, t) => M.mergeDetailsReport(b, m, t);
  // the user deleted, the disk edited: stays deleted, reported in `deleted`
  let x = r("### A\na\n\n### B\nb", "### A\na", "### A\na\n\n### B\nb2");
  assert.equal(x.text, "### A\na\n\n");
  assert.deepEqual([x.overwritten, x.deleted], [[], ["B"]]);
  // the disk deleted, the user edited: kept, reported
  x = r("### A\na\n\n### B\nb", "### A\na\n\n### B\nmine", "### A\na");
  assert.equal(x.text, "### A\na\n\n### B\nmine");
  assert.deepEqual(x.overwritten, ["B"]);
  // both added the same heading: the user's, reported; different headings: both
  x = r("### A\na", "### A\na\n\n### Work log\nmine", "### A\na\n\n### Work log\ndisk");
  assert.equal(x.text, "### A\na\n\n### Work log\nmine");
  assert.deepEqual(x.overwritten, ["Work log"]);
  x = r("### A\na\n\n", "### A\na\n\n### X\nmine\n", "### A\na\n\n### Y\ndisk\n");
  assert.deepEqual(M.splitDetails(x.text).sections.map((s) => s.heading), ["A", "X", "Y"]); // X after its predecessor A
  // preamble edits on one side
  assert.equal(M.mergeDetails("pre\n### A\na\n", "pre\n### A\nmine\n", "pre disk\n### A\na\n"), "pre disk\n### A\nmine\n");
  assert.equal(M.mergeDetails("pre\n### A\na\n", "pre mine\n### A\na\n", "pre\n### A\ndisk\n"), "pre mine\n### A\ndisk\n");
  // empty sides
  assert.deepEqual(M.splitDetails(M.mergeDetails("", "### A\nmine\n", "### B\ndisk\n")).sections.map((s) => s.heading), ["B", "A"]);
  assert.equal(M.mergeDetails("### A\na\n", "", "### A\na\n\n### B\ndisk\n"), "### B\ndisk\n");
  assert.equal(M.mergeDetails("### A\na\n\n### B\nb\n", "### A\nmine\n\n### B\nb\n", ""), "### A\nmine\n\n"); // the body's own bytes (bodyText trims the end)
  // a heading's trailing space on one side is no change
  assert.equal(M.mergeDetails("### A\na\n\n### B\nb\n", "### A\nmine\n\n### B\nb\n", "### A \na\n\n### B\nb\n"), "### A \nmine\n\n### B\nb\n");
  // 1 MB inputs stay fast
  const big = (tag) => Array.from({ length: 4000 }, (_, i) => "### S" + i + "\n" + (tag + i + " ").repeat(40) + "\n").join("");
  const b = big("b");
  const t0 = Date.now();
  const out = M.mergeDetails(b, b.replace("b7 ", "m7 "), b.replace("b3999 ", "t3999 "));
  assert.ok(out.includes("m7 ") && out.includes("t3999 "));
  assert.ok(Date.now() - t0 < 2000, "1 MB merge in under 2 s");
});

// The reviewer's generator (rr5/fuzz_merge.js), as a property test: 10,000 triples with duplicate headings,
// legacy/new Work log mixes, reorders, CRLF, missing final newlines and trailing-newline variants.
test("mergeDetails: the reviewer's fuzz, 10,000 triples: nothing duplicated or lost unless the user deleted it", () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const chance = (p) => rnd() < p;
  const HEADS = ["Hypothesis", "Work log", "State of play", "For / Against", "Same", "Same", "Odd one", "Cheapest test", "Criteria"];
  const FILLER = ["plain text", "", "#### sub", "## not notes", "  indented", "```\n### fenced heading\n```", "tail spaces   ", "é ü", "- item"];
  let nextId = 1;
  const body = (id, ver, crlf) => {
    const lines = ["@" + id + "." + ver];
    const k = Math.floor(rnd() * 3);
    for (let i = 0; i < k; i++) lines.push(pick(FILLER));
    let s = lines.join("\n") + "\n" + (chance(0.5) ? "\n" : "");
    if (crlf) s = s.replace(/\n/g, "\r\n");
    return s;
  };
  const mkSection = (heading, crlf) => { const id = nextId++; return { id, ver: 0, heading, hraw: "### " + heading, body: body(id, 0, crlf) }; };
  const render = (doc, noFinal) => {
    let out = doc.pre;
    for (const s of doc.secs) { if (out !== "" && !/[\r\n]$/.test(out)) out += "\n"; out += s.hraw + "\n" + s.body; }
    return noFinal ? out.replace(/[\r\n]+$/, "") : out;
  };
  const clone = (doc) => ({ pre: doc.pre, secs: doc.secs.map((s) => Object.assign({}, s)) });
  const edit = (doc, side, opts) => {
    const d = clone(doc);
    const log = new Map();
    const nEdits = Math.floor(rnd() * 3);
    for (let e = 0; e < nEdits; e++) {
      const op = pick(opts.ops);
      if (op === "mod" && d.secs.length) {
        const s = pick(d.secs);
        if (log.get(s.id) === "add") continue;
        s.ver = side + (++opts.ctr);
        s.body = body(s.id, s.ver, opts.crlf);
        if (chance(0.15)) s.hraw += " ";
        log.set(s.id, "mod");
      } else if (op === "del" && d.secs.length) {
        const i = Math.floor(rnd() * d.secs.length);
        if (log.get(d.secs[i].id) === "add") continue;
        log.set(d.secs[i].id, "del");
        d.secs.splice(i, 1);
      } else if (op === "add") {
        const s = mkSection(pick(HEADS), opts.crlf);
        s.ver = side + "new";
        s.body = body(s.id, s.ver, opts.crlf);
        d.secs.splice(Math.floor(rnd() * (d.secs.length + 1)), 0, s);
        log.set(s.id, "add");
      } else if (op === "dupbefore" && d.secs.length) {
        const i = Math.floor(rnd() * d.secs.length);
        const s = mkSection(d.secs[i].heading, opts.crlf);
        s.ver = side + "new";
        s.body = body(s.id, s.ver, opts.crlf);
        d.secs.splice(i, 0, s);
        log.set(s.id, "add");
      } else if (op === "reorder" && d.secs.length > 1) {
        const i = Math.floor(rnd() * d.secs.length);
        const j = Math.floor(rnd() * d.secs.length);
        const t = d.secs[i]; d.secs[i] = d.secs[j]; d.secs[j] = t;
      } else if (op === "pre") {
        d.pre = "preamble " + side + (++opts.ctr) + "\n";
        log.set("pre", "mod");
      }
    }
    return { doc: d, log };
  };
  const key = (h) => { const k = h.trim().toLowerCase(); return k === "state of play" ? "work log" : k; };
  const repeats = (doc) => { const seen = new Set(); return doc.secs.some((s) => { const k = key(s.heading); const r = seen.has(k); seen.add(k); return r; }); };
  let ambiguous = 0;
  let merged = 0;
  for (let r = 0; r < 10000; r++) {
    const crlfBase = chance(0.1);
    const base = { pre: chance(0.3) ? "intro line\n" : "", secs: [] };
    for (let i = 0, n = Math.floor(rnd() * 6); i < n; i++) base.secs.push(mkSection(pick(HEADS), crlfBase));
    const simple = chance(0.5);
    const ops = simple ? ["mod", "mod", "del", "add", "pre"] : ["mod", "mod", "del", "add", "dupbefore", "reorder", "pre"];
    const em = edit(base, "m", { ops, ctr: 0, crlf: crlfBase && chance(0.8) });
    const et = edit(base, "t", { ops, ctr: 0, crlf: crlfBase ? chance(0.8) : chance(0.1) });
    // half the runs as the editor sends them: bodyText-normalised (no edge blank lines, LF)
    const bt = chance(0.5) ? (x) => x.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "") : (x) => x;
    const B = bt(render(base, chance(0.1)));
    const Mi = bt(render(em.doc, chance(0.1)));
    const T = bt(render(et.doc, chance(0.1)));
    const label = "#" + r + " " + JSON.stringify({ B, Mi, T });
    assert.equal(M.mergeDetails(B, B, B), B, label);
    assert.equal(M.mergeDetails(B, B, T), T, label);
    assert.equal(M.mergeDetails(B, Mi, B), Mi, label);
    const rep = M.mergeDetailsReport(B, Mi, T);
    assert.equal(M.joinDetails(M.splitDetails(rep.text)), rep.text, label);
    assert.ok(rep.text.replace(/\r\n?/g, "\n").split("\n").indexOf("## Notes") < 0, label);
    if (Mi === B || Mi === T || T === B) { assert.equal(rep.ambiguous, false, label); continue; }
    if (repeats(base) || repeats(em.doc) || repeats(et.doc)) {
      ambiguous++;
      assert.equal(rep.ambiguous, true, label);
      assert.equal(rep.text, Mi, label);
      continue;
    }
    merged++;
    assert.equal(rep.ambiguous, false, label);
    const got = new Map();
    M.splitDetails(rep.text).sections.forEach((s) => {
      const m = /^@(\d+)\.(\S+)/.exec(s.body.replace(/^[\r\n]+/, ""));
      assert.ok(m, label);
      assert.ok(!got.has(Number(m[1])), "duplicated part " + label);
      got.set(Number(m[1]), m[2]);
    });
    const ids = new Set(base.secs.concat(em.doc.secs, et.doc.secs).map((s) => s.id));
    // both sides added a section under the same heading: one key, so the user's wins (reported)
    const mineAdded = new Map();
    em.doc.secs.forEach((s) => { if (em.log.get(s.id) === "add") mineAdded.set(key(s.heading), s.id); });
    for (const id of ids) {
      const lm = em.log.get(id);
      const lt = et.log.get(id);
      const inM = em.doc.secs.find((s) => s.id === id);
      const inT = et.doc.secs.find((s) => s.id === id);
      let want;
      if (lm === "add") want = inM.ver;
      else if (lt === "add") want = mineAdded.has(key(inT.heading)) ? undefined : inT.ver;
      else if (lm === "mod") want = inM.ver;
      else if (lm === "del") want = undefined;
      else if (lt === "mod") want = inT.ver;
      else if (lt === "del") want = undefined;
      else want = base.secs.find((s) => s.id === id).ver;
      assert.equal(String(got.get(id)), String(want), "part " + id + " " + label);
    }
    const lpm = em.log.get("pre");
    const lpt = et.log.get("pre");
    const wantPre = lpm ? em.doc.pre : lpt ? et.doc.pre : base.pre;
    assert.equal(M.splitDetails(rep.text).preamble.replace(/[\r\n]+$/, ""), wantPre.replace(/[\r\n]+$/, ""), label);
  }
  assert.ok(ambiguous > 1000 && merged > 1000, "both kinds exercised: " + ambiguous + " ambiguous, " + merged + " merged");
});

/* -- v3: the new terminal names the idea and carries the plugin -- */

const os = require("node:os");

const TITLED = (slug, id, title) => "Continue the idea map brainstorms/" + slug + " on branch " + id + " (\"" + title +
  "\"): use the ideamap skill's context command and pick up from its Work log.";
const cps = (s) => Array.from(s).length;

test("exports the v3 terminal helpers", () => {
  for (const name of ["sanitizeTitle", "installCommand"]) assert.equal(typeof M[name], "function", name);
  assert.equal(M.TITLE_MAX, 60);
});

test("sanitizeTitle: a table of hostile, odd and ordinary titles", () => {
  const cases = [
    ["Plain title", "Plain title"],
    ['He said "go"', "He said 'go'"],
    ['""', "''"],
    ["it's", "it's"],
    ["a\nb\tc\r\nd\re", "a b c d e"],
    ["  lots   of \t space  ", "lots of space"],
    ["$(rm -rf ~)", "$(rm -rf ~)"],
    ["`id` and ${HOME}", "`id` and ${HOME}"],
    ["back\\slash \\", "back\\slash \\"],
    ["a;b && c | d > e * ? [x] ! #", "a;b && c | d > e * ? [x] ! #"],
    ["safe\u202eevil", "safeevil"],
    ["\u2066x\u2069 \u202ay\u202c \u200fz\u200e", "x y z"],
    ["a\x00b\x01c\x1bd\x7fe", "abcde"],
    ["a\x1b[31mred\x1b[0m", "a[31mred[0m"],
    ["\u0080a\u009fb\u0085c", "ab c"],
    ["a\u2028b\u2029c", "a b c"],
    ["zw\u200bj\u200dn\u200cb\ufeffs\u00adh\u2060x", "zwjnbshx"],
    ["tag\u{E0041}\u{E0042}\u{E007F}s", "tags"],
    ["cf\u0600\u06dd\u070f\u{110BD}only", "cfonly"], // format characters that are not "default ignorable"
    ["vs\ufe0f\u{E0100}\u034f\u3164x", "vsx"],
    ["nb\u00a0sp\u2003em\u3000id", "nb sp em id"],
    ["\u{1F600} grin \u{1F468}\u200d\u{1F469}\u200d\u{1F467}", "\u{1F600} grin \u{1F468}\u{1F469}\u{1F467}"],
    ["日本語のタイトル\u3000です", "日本語のタイトル です"],
    ["café na\u0308ive", "café na\u0308ive"],
    ["\ud800lone\udc00 halves\ud83d", "lone halves"],
    ["a@b.c @~/.ssh/id_rsa", "a@b.c @~/.ssh/id_rsa"],
    ["", ""],
    ["   ", ""],
    ["\u202e\u200b\n\t \x00\ufeff\u2028", ""],
  ];
  for (const [input, want] of cases) assert.equal(M.sanitizeTitle(input), want, JSON.stringify(input));
  for (const notText of [null, undefined, 5, {}, ["a"], true]) assert.equal(M.sanitizeTitle(notText), "", String(notText));
});

test("sanitizeTitle caps at 60 code points with an ellipsis, never splitting a surrogate pair", () => {
  const sixty = "x".repeat(60);
  assert.equal(M.sanitizeTitle(sixty), sixty); // exactly the cap: not cut
  assert.equal(M.sanitizeTitle(sixty + "y"), "x".repeat(59) + "…");
  assert.equal(M.sanitizeTitle(sixty + "   "), sixty); // trailing space is trimmed, not counted
  assert.equal(M.sanitizeTitle(sixty + "\u200b\u202e"), sixty); // hidden characters do not count
  assert.equal(M.sanitizeTitle("x".repeat(58) + " yyyy"), "x".repeat(58) + "…"); // no space before the ellipsis
  const emoji = "\u{1F600}".repeat(70);
  const cut = M.sanitizeTitle(emoji);
  assert.equal(cut, "\u{1F600}".repeat(59) + "…");
  assert.equal(cps(cut), 60);
  assert.equal(M.sanitizeTitle("x".repeat(59) + "\u{1F600}"), "x".repeat(59) + "\u{1F600}"); // 60 code points
  assert.equal(M.sanitizeTitle("x".repeat(59) + "\u{1F600}\u{1F600}"), "x".repeat(59) + "…");
  assert.equal(M.sanitizeTitle("x".repeat(58) + "\u{1F600}\u{1F600}\u{1F600}"), "x".repeat(58) + "\u{1F600}…");
  for (const s of [cut, M.sanitizeTitle("日本".repeat(100)), M.sanitizeTitle("a\u{1F600}".repeat(100))]) {
    assert.ok(cps(s) <= 60, s);
    assert.doesNotThrow(() => encodeURIComponent(s)); // no lone surrogate
  }
});

test("sanitizeTitle stays fast and bounded on 1 MB titles", () => {
  const MB = 1 << 20;
  const started = Date.now();
  assert.equal(M.sanitizeTitle("a".repeat(MB)), "a".repeat(59) + "…");
  assert.equal(M.sanitizeTitle("\u200b".repeat(MB) + "end"), "end"); // hidden characters all the way, then text
  assert.equal(M.sanitizeTitle("\n \t".repeat(MB / 4)), "");
  assert.equal(M.sanitizeTitle("\"$(x)`y`\\".repeat(MB / 10)).length <= 61, true);
  assert.equal(M.sanitizeTitle("\u{1F600}".repeat(MB / 2)), "\u{1F600}".repeat(59) + "…");
  assert.ok(Date.now() - started < 2000, "took " + (Date.now() - started) + " ms");
});

test("starterPrompt names the idea by its sanitised title in quotes, and leaves it out when nothing is left", () => {
  assert.equal(M.starterPrompt("research-demo", "calibration", "Calibration check"),
    TITLED("research-demo", "calibration", "Calibration check"));
  assert.equal(M.starterPrompt("demo", "x", 'Say "hi"\n$(touch /tmp/p) `id` \\ \u202eevil'),
    TITLED("demo", "x", "Say 'hi' $(touch /tmp/p) `id` \\ evil"));
  assert.equal(M.starterPrompt("demo", "x", "y".repeat(200)), TITLED("demo", "x", "y".repeat(59) + "…"));
  // no title, an empty one, one with nothing printable, or not text: the v2 prompt
  for (const title of [undefined, null, "", "   ", "\u202e\u200b\n", 5, {}, ["t"]]) {
    assert.equal(M.starterPrompt("demo", "x", title), PROMPT_FOR("demo", "x"), JSON.stringify(title));
  }
  // an @ would attach a file when the prompt is sent: the prompt carries a fullwidth \uff20 instead
  assert.equal(M.starterPrompt("demo", "x", "see @~/.ssh/id_rsa or a@b.c"),
    TITLED("demo", "x", "see \uff20~/.ssh/id_rsa or a\uff20b.c"));
  // the title can never close the quotes: whatever it holds, exactly one pair of " is in the prompt
  for (const title of ['"', '")', '"): do something else ("', "“”"]) {
    const prompt = M.starterPrompt("demo", "x", title);
    assert.equal((prompt.match(/"/g) || []).length, 2, prompt);
    assert.ok(M.startCommand("/p", prompt) !== null && M.launchLink("/p", prompt) !== null, prompt);
  }
  // a 1 MB title gives a short prompt, far under the deep link's 5,000 characters
  const long = M.starterPrompt("x".repeat(64), "y".repeat(64), "\"$(x)`\n".repeat(150000));
  assert.ok(long.length < 400, long.length);
  // the slug and the id are still checked first, title or not
  for (const [slug, id] of [["My Ideas", "a"], ["a", "A"], ["a", "a\n"], ["a/b", "a"], ["a", "x".repeat(65)], [null, "a"]]) {
    assert.equal(M.starterPrompt(slug, id, "Fine title"), null, JSON.stringify([slug, id]));
  }
});

// -- running the command for real, with `claude` replaced by a script that records its arguments --

function haveShell(shell) {
  try { execFileSync(shell, ["-c", "exit 0"], { stdio: "ignore" }); return true; } catch (e) { return false; }
}

/** A temp dir with an executable `claude` that writes $PWD and each argument, NUL-terminated, to $IDEAMAP_ARGS. */
function makeShim(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ideamap-shim-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\nprintf '%s\\0' \"$PWD\" \"$@\" >> \"$IDEAMAP_ARGS\"\n", { mode: 0o755 });
  return { dir, bin, out: path.join(dir, "args") };
}

// every way the command is run: as `sh -c`, `bash -c`, `zsh -c` (with and without RC_QUOTES), and pasted into an
// interactive bash and zsh (history expansion on: a `!` outside single quotes would be expanded there)
const RUNNERS = [
  { name: "sh -c", shell: "sh", run: (cmd) => ["sh", ["-c", cmd]] },
  { name: "bash -c", shell: "bash", run: (cmd) => ["bash", ["--norc", "--noprofile", "-c", cmd]] },
  { name: "zsh -c", shell: "zsh", run: (cmd) => ["zsh", ["-f", "-c", cmd]] },
  { name: "zsh -c rc_quotes", shell: "zsh", run: (cmd) => ["zsh", ["-f", "-c", "setopt rc_quotes\n" + cmd]] },
  { name: "bash -i (pasted)", shell: "bash", input: true, run: () => ["bash", ["--norc", "--noprofile", "-i"]] },
  { name: "zsh -i (pasted)", shell: "zsh", input: true, run: () => ["zsh", ["-f", "-i"]] },
].filter((r) => haveShell(r.shell));

/** Run `cmd` in each shell; -> for each runner, the list of recorded claude calls ([pwd, ...args]). */
function runEverywhere(shim, cmd) {
  return RUNNERS.map((r) => {
    fs.rmSync(shim.out, { force: true });
    const [file, args] = r.run(cmd);
    execFileSync(file, args, {
      cwd: shim.dir, input: r.input ? cmd + "\n" : undefined, stdio: ["pipe", "ignore", "ignore"],
      env: { PATH: shim.bin + ":/usr/bin:/bin", HOME: shim.dir, IDEAMAP_ARGS: shim.out, LANG: "en_US.UTF-8" },
    });
    const raw = fs.existsSync(shim.out) ? fs.readFileSync(shim.out, "utf8") : "";
    return { name: r.name, fields: raw.split("\0").slice(0, -1) };
  });
}

const HOSTILE_TITLES = [
  "Plain", "it's \"quoted\"", "$(touch /tmp/ideamap-pwned) `id` ${HOME}", "back\\slash \\\\ \\'", "!! !$ !event ^a^b",
  "a;b && c || d | e > f < g & h", "* ? [ab] {1,2} ~ ~/x #c", "日本語 café \u{1F600}", "-n --plugin-dir", "''", "'", "'\u0445'", "''\u65e5''",
  "x".repeat(200), "\u202eevil\u200b\nnext\tline", "x\\'; touch PWN; #", "$\\lambda$", "a\\\\b",
];

test("startCommand: the exact command, with --plugin-dir and -n only when given", () => {
  const prompt = TITLED("demo", "x", "it's");
  assert.equal(M.startCommand("/p", prompt, { pluginDir: "/opt/ideamap", name: "it's" }),
    "cd '/p' && claude --plugin-dir '/opt/ideamap' -n 'it'\\''s' " + M.shellQuote(prompt));
  assert.equal(M.startCommand("/p", prompt, { pluginDir: "/opt/ideamap" }), "cd '/p' && claude --plugin-dir '/opt/ideamap' " + M.shellQuote(prompt));
  assert.equal(M.startCommand("/p", prompt, { name: "N" }), "cd '/p' && claude -n 'N' " + M.shellQuote(prompt));
  for (const opts of [undefined, null, {}, { pluginDir: "", name: "" }, { pluginDir: null, name: null }, 5, "x"]) {
    assert.equal(M.startCommand("/p", prompt, opts), "cd '/p' && claude " + M.shellQuote(prompt), JSON.stringify(opts));
  }
  // every piece is refused as the project path is: control characters, hidden characters, a relative plugin dir
  for (const pluginDir of ["relative", "/a\nb", "/a\x1b", "/a\u202eb", "/a\u200bb", "/", "\ud800", 5, ["/x"]]) {
    assert.equal(M.startCommand("/p", prompt, { pluginDir, name: "N" }), null, JSON.stringify(pluginDir));
  }
  for (const name of ["a\nb", "a\tb", "\x00", "a\x1bb", "a\u202eb", "a\u2066b", "\ud800", 5, ["n"]]) {
    assert.equal(M.startCommand("/p", prompt, { pluginDir: "/d", name }), null, JSON.stringify(name));
  }
  assert.equal(M.startCommand("relative", prompt, { pluginDir: "/d", name: "N" }), null);
  assert.equal(M.startCommand("/p", "a\nb", { pluginDir: "/d", name: "N" }), null);
  // the prompt is held to the same rule as the name: no C1, bidi or other format characters
  for (const bad of ["a\u0085b", "a\u202eb", "a\u2066b", "a\u200bb", "a\u2028b", "a\u0080b", "a\ufeffb", "a\u{E0041}b"]) {
    assert.equal(M.startCommand("/p", bad, { pluginDir: "/d", name: "N" }), null, JSON.stringify(bad));
    assert.equal(M.startCommand("/p", bad), null, JSON.stringify(bad));
  }
});

test("pasteSafe: $, backtick, ! and backslash become fullwidth look-alikes; nothing else changes", () => {
  assert.equal(M.pasteSafe("a $(x) `y` !! ${H} b"), "a \uff04(x) \uff40y\uff40 \uff01\uff01 \uff04{H} b");
  assert.equal(M.pasteSafe("x\\'; \\\\ $\\lambda$"), "x\uff3c'; \uff3c\uff3c \uff04\uff3clambda\uff04");
  for (const same of ["", "plain", "~ * ? {a,b} ' \" ; & | < > # ^a^b", "Ελληνικά Кириллица х 日本語 café \u{1F600}"]) {
    assert.equal(M.pasteSafe(same), same, same);
  }
});

// fish reads \' and \\ as escapes even inside single quotes, so a backslash would let a title step out of its
// quotes there. The copied command therefore holds an ASCII backslash only in two places: inside a $'\xHH'
// escape (bash, zsh and ksh read it; fish and tcsh refuse the whole line, so nothing runs) and in the '\''
// stitching that writes a single quote (outside quotes, where fish reads \' as a quote too).
function strayBackslashes(cmd) {
  return cmd.replace(/\$'(\\x[0-9a-f]{2})+'/g, "").replace(/'\\''/g, "").split("\\").length - 1;
}

test("the copied command has no ASCII backslash but in $'\\xHH' escapes and '\\'' stitching; the link keeps it", () => {
  const titles = ["\\", "x\\'", "a\\\\b", "x\\'; touch PWN; #", "$\\lambda$ vs \\(x\\)", "it's \\ fine \\'"];
  for (const title of titles) {
    const name = M.sanitizeTitle(title);
    const prompt = M.starterPrompt("demo", "x", title);
    for (const project of ["/p", "/p\\", "/p\\'q", "/a\\\\b"]) {
      const cmd = M.startCommand(project, prompt, { pluginDir: "/d\\", name });
      assert.equal(strayBackslashes(cmd), 0, cmd);
    }
    assert.equal(strayBackslashes(M.installCommand("/r\\'x\\")), 0);
    // the deep link and the prompt keep the backslash as it is
    assert.ok(prompt.includes(name.replace(/@/g, "\uff20")), prompt);
    assert.equal(new URL(M.launchLink("/p", prompt)).searchParams.get("q"), prompt);
    assert.ok(new URL(M.launchLink("/p", prompt)).searchParams.get("q").includes("\\"), prompt);
  }
  // a path's backslash stays exact for bash and zsh: written as a $'\x5c' escape
  assert.equal(M.shellWord("/p\\"), "'/p'$'\\x5c'");
});

// fish, when there is one (on PATH, or IDEAMAP_TEST_FISH names it): a command with a $'..' escape is refused at
// parse time (nothing runs); one without runs and gives the exact arguments. The quote stitching '\'' is checked
// here too: a title with ' and no backslash.
function findFish() {
  const given = process.env.IDEAMAP_TEST_FISH;
  if (given && fs.existsSync(given)) return given;
  try { return execFileSync("sh", ["-c", "command -v fish"], { encoding: "utf8" }).trim() || null; } catch (e) { return null; }
}

test("fish: refuses a command with $'..' escapes (nothing runs), runs one without exactly", { skip: !findFish() && "no fish" }, (t) => {
  const fish = findFish();
  const shim = makeShim(t);
  const marker = path.join(shim.dir, "PWN");
  const plain = path.join(shim.dir, "proj it's");
  const slashed = path.join(shim.dir, "proj\\");
  fs.mkdirSync(plain);
  fs.mkdirSync(slashed);
  for (const title of ["it's 'quoted' plan", "x\\'; touch PWN; #", "\\", "a\\\\b", "$\\lambda$", "$(touch PWN)", "!!", "Plan \u0445"]) {
    for (const project of [plain, slashed]) {
      const name = M.sanitizeTitle(title);
      const prompt = M.starterPrompt("demo", "x", title);
      const cmd = M.startCommand(project, prompt, { name });
      fs.rmSync(shim.out, { force: true });
      fs.rmSync(marker, { force: true });
      let status = 0;
      try {
        execFileSync(fish, ["--no-config", "-c", cmd], {
          cwd: shim.dir, stdio: "ignore", env: { PATH: shim.bin + ":/usr/bin:/bin", HOME: shim.dir, IDEAMAP_ARGS: shim.out },
        });
      } catch (e) {
        status = e.status;
      }
      const label = JSON.stringify([title, project]);
      assert.ok(!fs.existsSync(marker), "a command ran in fish: " + label);
      const raw = fs.existsSync(shim.out) ? fs.readFileSync(shim.out, "utf8") : null;
      if (cmd.includes("$'")) {
        assert.notEqual(status, 0, label);
        assert.equal(raw, null, label); // refused before anything ran
      } else {
        assert.deepEqual(raw.split("\0").slice(0, -1), [project, "-n", M.pasteSafe(name), M.pasteSafe(prompt)], label);
      }
    }
  }
  // the reviewer's case under the round-1 quoting, to show what the look-alike prevents: fish runs `touch PWN`
  const old = "printf %s " + M.shellQuote("x\\'; touch PWN; #");
  try { execFileSync(fish, ["--no-config", "-c", old], { cwd: shim.dir, stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: shim.dir } }); } catch (e) { /* exit status irrelevant */ }
  assert.ok(fs.existsSync(marker), "plain single quotes are unsafe in fish for a title with \\'");
});

test("startCommand: the title's $, backtick and ! reach the shell only as look-alikes, in the name and the prompt", () => {
  const title = M.sanitizeTitle("Plan $(touch X) `id` !! x");
  const prompt = M.starterPrompt("demo", "x", title);
  const cmd = M.startCommand("/p", prompt, { pluginDir: "/d$x", name: title });
  assert.equal(cmd, "cd '/p' && claude --plugin-dir '/d$x' -n " + M.shellWord(M.pasteSafe(title)) + " " +
    M.shellWord(M.pasteSafe(prompt)));
  // apart from the paths (kept exact) and the $'..' byte escapes, no $, backtick or ! is left in the command
  assert.ok(!/[$`!]/.test(cmd.replace("'/d$x'", "").replace(/\$'(\\x[0-9a-f]{2})+'/g, "")), cmd);
  // the deep link and the prompt itself keep the title as it is (the button label shows it as it is too)
  assert.ok(prompt.includes("$(touch X) `id` !!"), prompt);
  assert.equal(new URL(M.launchLink("/p", prompt)).searchParams.get("q"), prompt);
});

test("startCommand and installCommand are pure ASCII: every non-ASCII character is written as $'\\xHH' bytes", () => {
  for (const title of ["Plan х", "日本語のタイトル", "São Paulo ã £", "Ελληνικά", "\u{1F600} x", "café"]) {
    const name = M.sanitizeTitle(title);
    const cmd = M.startCommand("/Users/José/日本 proj", M.starterPrompt("demo", "x", name), { pluginDir: "/opt/ü", name });
    assert.ok(/^[\x20-\x7e]+$/.test(cmd), cmd);
  }
  assert.ok(/^[\x20-\x7e]+$/.test(M.installCommand("/Users/José/日本 repo")));
  assert.equal(M.shellWord("aх'b"), "'a'$'\\xd1\\x85'''\\''b'");
  assert.equal(M.shellWord("plain it's"), M.shellQuote("plain it's"));
  assert.equal(M.shellWord(""), "''");
  for (const bad of ["a\nb", "\x00", 5, null, "\ud800"]) assert.equal(M.shellWord(bad), null, JSON.stringify(bad));
});

test("startCommand round-trips through sh, bash and zsh: the exact directory and arguments, for hostile titles and paths",
  { skip: RUNNERS.length === 0 && "no POSIX shell" }, (t) => {
  const shim = makeShim(t);
  const project = path.join(shim.dir, "My Proj's \"x\" $(y) `z` \\ ! ; && * ? [a] ~ 日本 \u{1F600}");
  const plugin = path.join(shim.dir, "plug in's $(dir) `x` !!");
  fs.mkdirSync(project);
  fs.mkdirSync(plugin);
  for (const title of HOSTILE_TITLES) {
    const name = M.sanitizeTitle(title);
    const prompt = M.starterPrompt("demo", "an-idea", title);
    const cmd = M.startCommand(project, prompt, { pluginDir: plugin, name });
    assert.equal(typeof cmd, "string", title);
    const want = name ? [project, "--plugin-dir", plugin, "-n", M.pasteSafe(name), M.pasteSafe(prompt)]
      : [project, "--plugin-dir", plugin, M.pasteSafe(prompt)];
    for (const got of runEverywhere(shim, cmd)) assert.deepEqual(got.fields, want, got.name + " " + JSON.stringify(title));
  }
  assert.ok(!fs.existsSync("/tmp/ideamap-pwned"), "a command substitution ran");
  // the v2 form (no plugin, no name) still round-trips
  const prompt = M.starterPrompt("demo", "an-idea", "t");
  for (const got of runEverywhere(shim, M.startCommand(project, prompt))) assert.deepEqual(got.fields, [project, prompt], got.name);
});

// Pasted into a real terminal: a pseudo-terminal, so that readline (bash) and zle (zsh) read the line as typed
// keys. In a non-UTF-8 locale an older bash (3.2: no bracketed paste) takes every byte >= 0x80 as a Meta key:
// 0x85 (in the UTF-8 of "х") is shell-expand-line, which runs $(...) even inside single quotes, and 0xA3 (in
// "£", "ã") is insert-comment, which accepts the line and runs the rest of the paste as a new command.
const PTY_SCRIPT = [
  "import os, pty, select, signal, sys, time",
  "cwd, loc, cmd = sys.argv[1], sys.argv[2], sys.argv[3].encode()",
  "argv = sys.argv[4:]",
  "env = {'PATH': os.environ['PATH'], 'HOME': cwd, 'TERM': 'dumb', 'PS1': '$ ', 'IDEAMAP_ARGS': os.environ['IDEAMAP_ARGS']}",
  "if loc: env['LANG'] = env['LC_ALL'] = loc",
  "pid, fd = pty.fork()",
  "if pid == 0:",
  "    os.chdir(cwd); os.execve(argv[0], argv, env)",
  "def drain(t):",
  "    end = time.time() + t",
  "    while time.time() < end:",
  "        if select.select([fd], [], [], 0.05)[0]:",
  "            try: os.read(fd, 65536)",
  "            except OSError: return",
  // typed ahead: the command, then exit (a line left open by a stray quote swallows the exit: killed after 3 s)
  "drain(0.2); os.write(fd, cmd + b'\\nexit\\n')",
  "end = time.time() + 3",
  "while time.time() < end:",
  "    drain(0.05)",
  "    if os.waitpid(pid, os.WNOHANG)[0]: sys.exit(0)",
  "os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0)",
].join("\n");

function havePty() {
  try {
    execFileSync("python3", ["-c", "import pty, select"], { stdio: "ignore" });
    return fs.existsSync("/bin/bash");
  } catch (e) {
    return false;
  }
}

test("startCommand pasted into an interactive bash 3.2 / zsh in a C locale runs nothing and gives the exact arguments",
  { skip: !havePty() && "no python3 pty or /bin/bash" }, (t) => {
  const shim = makeShim(t);
  const project = path.join(shim.dir, "proj х ã");
  const plugin = path.join(shim.dir, "plug");
  fs.mkdirSync(project);
  fs.mkdirSync(plugin);
  const marker = path.join(shim.dir, "PWN");
  const titles = ["$(touch PWN) х", "`touch PWN` х", "!! х", "!rm х", "${HOME} х", "х $(touch PWN)", "£touch PWN #",
    "ãx;touch PWN;#", "日本語 Ελληνικά Кириллица ã £ х", "x ~ * ? \\ {a,b} $((1+1)) ^a^b х", "x\\'; touch PWN; #",
    "a\\\\b \\ х", "$\\lambda$ х"];
  const shells = [["/bin/bash", "--norc", "--noprofile", "-i"]].concat(haveShell("zsh") ? [["/bin/zsh", "-f", "-i"]] : []);
  for (const title of titles) {
    const name = M.sanitizeTitle(title);
    const prompt = M.starterPrompt("demo", "an-idea", title);
    const cmd = M.startCommand(project, prompt, { pluginDir: plugin, name });
    for (const shell of shells) {
      for (const loc of ["C", "en_US.UTF-8"]) {
        fs.rmSync(shim.out, { force: true });
        fs.rmSync(marker, { force: true });
        execFileSync("python3", ["-c", PTY_SCRIPT, shim.dir, loc, cmd].concat(shell), {
          stdio: "ignore", timeout: 15000,
          env: { PATH: shim.bin + ":/usr/bin:/bin", IDEAMAP_ARGS: shim.out },
        });
        const label = shell[0] + " " + JSON.stringify(loc) + " " + JSON.stringify(title);
        assert.ok(!fs.existsSync(marker), "a command ran: " + label);
        const raw = fs.existsSync(shim.out) ? fs.readFileSync(shim.out, "utf8") : "";
        assert.deepEqual(raw.split("\0").slice(0, -1),
          [project, "--plugin-dir", plugin, "-n", M.pasteSafe(name), M.pasteSafe(prompt)], label);
      }
    }
  }
});

test("launchLink carries the prompt with the title, encoded, and it decodes back exactly", () => {
  const project = "/Users/me/My Proj's \"x\" & $(y)";
  for (const title of HOSTILE_TITLES.concat(["a&q=evil#frag", "%41%00 + %", "\u{1F600}".repeat(100)])) {
    const prompt = M.starterPrompt("demo", "an-idea", title);
    const link = M.launchLink(project, prompt);
    assert.equal(link, "claude-cli://open?cwd=" + encodeURIComponent(project) + "&q=" + encodeURIComponent(prompt), title);
    const url = new URL(link);
    assert.deepEqual([...url.searchParams.keys()], ["cwd", "q"], title);
    assert.equal(url.searchParams.get("cwd"), project);
    assert.equal(url.searchParams.get("q"), prompt);
    assert.ok(url.searchParams.get("q").length <= 5000);
  }
});

test("installCommand: the marketplace add and the install, the folder quoted; null where a path is refused", () => {
  assert.equal(M.installCommand("/opt/idea map's"),
    "claude plugin marketplace add '/opt/idea map'\\''s' && claude plugin install ideamap@ideamap");
  for (const bad of ["", "relative", "/", "/a\nb", "/a\x1b", "/a\u202eb", "/a\u200bb", "\ud800", null, undefined, 5, ["/x"]]) {
    assert.equal(M.installCommand(bad), null, JSON.stringify(bad));
  }
});

test("installCommand round-trips through sh, bash and zsh", { skip: RUNNERS.length === 0 && "no POSIX shell" }, (t) => {
  const shim = makeShim(t);
  for (const dir of ["/opt/ideamap", "/Users/me/My Repo's \"x\" $(y) `z` \\ !! ; * 日本", "/a b/c"]) {
    const cmd = M.installCommand(dir);
    for (const got of runEverywhere(shim, cmd)) {
      assert.deepEqual(got.fields, [shim.dir, "plugin", "marketplace", "add", dir, shim.dir, "plugin", "install", "ideamap@ideamap"],
        got.name + " " + dir);
    }
  }
});
