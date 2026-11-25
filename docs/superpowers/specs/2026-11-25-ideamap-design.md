# ideamap — design

## Context / why
Brainstorming with Claude in the CLI branches into sub-ideas, each with several alternatives. The chat is
linear, so the overall shape gets lost and there's no overview. **ideamap** keeps a live, zoomable,
editable map of a brainstorm while it happens, with each idea as its own Markdown file. A brainstorm can
be shared as **one self-contained HTML file** that anyone can open, explore and edit.
Start minimal. `visualID/` is empty (greenfield, not yet a git repo).

## Goals
- While brainstorming in Claude CLI, Claude writes the idea tree to disk **live**: one `.md` per idea.
- A local browser app shows the tree **left→right**. It zooms (out = titles only, in = more detail),
  branches can be folded, and a side panel edits the selected idea.
- The user can edit text and notes, change status, and add/delete ideas in the app. Claude sees those
  edits on its next reply.
- Others can **install the tool** and use it for their own brainstorms.
- **Sharing = one file, not the folder** (user's request): `export` produces a single self-contained
  `<slug>.html` with the app and all ideas embedded. Recipients open it in any browser (offline, no
  install), explore, and edit. To continue with Claude they `import` it back to a folder.

## Non-goals (v1)
- Real-time co-editing, hosting, accounts, servers beyond localhost.
- Merging two independently edited copies of a shared file (import refuses or overwrites, never merges).
- Drag-and-drop reparenting, cross-links between branches (graph edges). Both can be added later without
  changing the file format incompatibly.
- pip/PyPI packaging.

## Anti-goals (would make it a failure even if it "works")
- Losing or silently overwriting text the user typed (app edits, Notes, an unsaved shared file).
- Needing anything beyond **Python 3 (stdlib only) + a browser** to run the tool (+ Claude Code for live
  mapping), or anything beyond **a browser** to open a shared file.
- Mapping that makes Claude's chat replies noticeably noisier or slower *(my call)*.

## Approaches considered
| Approach | Trade-off | Outcome |
|---|---|---|
| **Claude skill that contains the app** (SKILL.md + `ideamap.py` + `index.html`), repo installable as a Claude plugin | Single shareable tool, no PyPI, and the app still runs without Claude via `python3 ideamap.py serve` | **Chosen by user** |
| Python package (`pip install ideamap`) + separate skill | Most familiar install for non-Claude users, but more packaging, and two things to keep in sync | Was my original pick; user simplified it to the above |
| Claude plugin only, no standalone app | Excludes people without Claude, and the browser still needs a helper to save | Rejected |
| Self-contained HTML as the *only* format | Zero install, but Claude can't write live into it and in-place saving only works in Chromium | Rejected as the working format; **adopted as the sharing format** (export/import), per user |

Map layout: **left→right tree + right-side editor** (user's choice over top-down and radial).
App edits in v1: **text + notes, status, add/delete ideas** (user's choice; drag and cross-links later).

## Design

### Brainstorm format (the working copy: a folder of Markdown files)
`./brainstorms/<slug>/` in whatever project the user is in *(my call)*. One file per node, flat (no
subfolders). **Filename stem = node id** (`[a-z0-9-]+`).

```markdown
---
id: sharing-git
title: Share via git
parent: how-to-share
kind: option
status: open
summary: Collaborators pull/push the folder; no server.
created: 2026-11-25T14:03:00
---
Details, pros/cons, reasoning.

## Notes
User/collaborator annotations. Claude never edits this section.
```
- Fields:
  - `parent`: empty for the root.
  - `kind`: `topic` (the root), `question` or `option`.
  - `status`: `open`, `chosen`, `rejected` or `parked`.
- Frontmatter rules:
  - Flat `key: value` lines only, parsed with the stdlib (no PyYAML).
  - **No inline comments**: a `#` is part of the value.
  - Unknown keys are kept, in their original order.
- The body is split at the first `## Notes` heading into **details** and **notes**.
- Tree structure:
  - The tree comes from `parent`, and siblings are ordered by `created`.
  - There is exactly one root (`id: root`, `kind: topic`).
  - A node whose parent is missing is shown under the root with a warning style.
- `question`/`option` are display hints only. Nesting is free.

### Tool repo layout (`visualID/` becomes the repo; name "ideamap" is a placeholder)
```
.claude-plugin/plugin.json        # makes the repo installable via /plugin
.claude-plugin/marketplace.json   # so others can: /plugin marketplace add <owner>/<repo>
hooks/hooks.json                  # UserPromptSubmit → `ideamap.py changes` (see below)
skills/ideamap/SKILL.md           # Claude's instructions
skills/ideamap/app/ideamap.py     # stdlib-only CLI + server
skills/ideamap/app/index.html     # the map + editor (one page, two storage modes)
skills/ideamap/app/vendor/        # d3.min.js, marked.min.js (vendored: offline + inlined on export)
examples/visual-id/*.md           # this very brainstorm as a demo/test fixture
tests/test_ideamap.py             # unittest
README.md                         # install, usage, with/without Claude, sharing
```
Manual install alternative: copy `skills/ideamap/` into `~/.claude/skills/`. Without the plugin there's no
hook, and SKILL.md's "check for changes each turn" rule is the fallback.

### `ideamap.py` subcommands
- **`serve <folder> [--port N]`**
  - Runs a `ThreadingHTTPServer` on **127.0.0.1**, using the first free port from 8765.
  - Writes `<folder>/.ideamap-server` (port, pid). If a live server for that folder already exists, it
    prints that server's URL and exits instead of starting a duplicate.
  - Detaches, so it outlives the Claude session. It opens the browser.
  - Endpoints:
    - `GET /` → index.html
    - `GET /vendor/*`
    - `GET /api/nodes` → JSON of all nodes (fields + details + notes + mtime)
    - `PUT /api/nodes/<id>` → write. The client sends the mtime it loaded, and the server replies
      **409** if the file changed on disk.
    - `POST /api/nodes` → create a child: id slugged from the title and made unique, `created` = now.
    - `DELETE /api/nodes/<id>` → delete the node and its descendants.
  - Ids are validated against the slug regex (no path traversal).
  - Every app-originated write is appended to `<folder>/.ideamap-log` (jsonl: time, action, id).
- **`stop <folder>`**: stops that folder's server.
- **`outline <folder>`**: prints a compact indented tree (`id [status] title: summary`). This is what
  Claude reads when opening or resuming.
- **`changes [<folder>]`**: lists app edits since it was last called, per brainstorm under
  `./brainstorms/` by default, with the edited files' paths. **It prints nothing when there are none**, so
  the hook adds no noise.
- **`export <folder> [-o out.html]`**
  - Writes one self-contained HTML file: index.html with the vendored JS inlined, plus all nodes as JSON
    in a `<script type="application/json" id="ideamap-data">` block. Every `<` is escaped as `\u003c`, so
    Markdown (`</script>`, `<!--`, `<script`) can't break out of the tag or confuse the HTML tokenizer.
  - Server/log files are not exported. The file is named `<slug>.html` by default.
- **`import <file.html> [folder]`**: extracts the JSON back into `.md` files. If the target exists, it
  refuses unless `--overwrite` is given.
- **Round trip**: folder → html → folder gives the same nodes, fields (with order), details and notes,
  written by one canonical serializer. File mtimes are not preserved.

### The app (`index.html`)
- Layout: map on the left/center, editor panel on the right, zoom controls `[-] [+] [fit]`.
- Tree: `d3.tree()` laid out left→right, with pan/zoom via `d3.zoom()`.
- **Semantic zoom** by zoom scale: far = titles only, mid = + one-line summary, near = + notes count.
- Styling: questions are plain labels with a "?", options are cards colored by status (chosen green,
  open grey, rejected struck-through, parked faded). Every node can fold/unfold its subtree with ▸.
- Editor:
  - Title, status (dropdown) and summary are form fields.
  - **Details** and **Notes** are separate textareas, with a Preview toggle (marked.js).
  - It saves on Ctrl+S or blur.
- Add child (question or option) and delete (with a confirm that names how many descendants go too).
- **Two storage modes**:
  - **Server mode**:
    - Uses `/api`, polling every ~1.5s. Nodes changed from outside are briefly highlighted.
    - The open editor isn't clobbered while it has unsaved changes.
    - A 409 shows a "changed on disk: reload / keep mine" banner and never overwrites silently.
  - **Standalone mode** (embedded data, opened from disk):
    - Edits are held in memory, with an "unsaved changes" indicator and a warning before closing.
    - Edits are also auto-backed-up to `localStorage`, keyed by slug + embedded-data hash. On reopen it
      offers to restore. All storage calls are wrapped in try/catch.
    - **Save** downloads an updated `<slug>.html` with the new data embedded (works in every browser).
      In Chrome/Edge it uses the File System Access API to save in place.

### Claude's behavior (`SKILL.md`)
- **Start**: `/ideamap <topic>` (exact slash name depends on plugin namespacing; builder decides) or
  "start an idea map for …". Claude creates `brainstorms/<slug>/root.md`, runs `serve` and gives the URL.
- **Open existing**: "open the idea map in <folder>" (or `<file>.html`, which Claude `import`s first).
  Claude runs `serve` and `outline` and summarizes the open questions.
- **During the session**:
  - When a fork appears, write one `question` node plus one `option` node per alternative, each with
    a ≤1-line summary and the details in the body.
  - When the user decides, set the status (chosen / rejected / parked).
- **Writing rules (protect user text)**:
  - Create new nodes with Write (new files only).
  - Change existing nodes only with targeted Edit. That fails if the file changed since Claude read it,
    and then Claude re-reads.
  - **Never Write over an existing node, never touch `## Notes`, never delete nodes** (mark them
    `rejected` instead).
- **App edits**: the plugin hook injects `changes` output when there is any. With a manual install, run
  `changes` at the start of each turn. Read the listed files before replying.
- **Share**: "share this idea map". Claude runs `export` and reports the `.html` path.
- Keep chat replies normal. Mapping happens through file writes and is mentioned only briefly.

## Calls I made from the builder check (user can override)
1. Claude protects user text by using Edit (which detects stale files) for existing nodes, instead of
   needing a separate write API in `ideamap.py`. Notes are a separate field in the editor.
2. A plugin hook surfaces app edits to Claude every turn, so it doesn't depend on Claude remembering a
   rule after a long session. It stays silent when nothing changed.
3. The round trip preserves the content exactly (not byte-for-byte). Frontmatter has no comments.
4. One background server per brainstorm, reused if already running, and it survives the Claude session
   (`stop` to end it).
5. Shared files auto-back-up edits in the browser, so closing without Save in Safari/Firefox doesn't lose
   work.

## Build order (detailed task plan via superpowers:writing-plans after approval)
1. Format: parse/serialize (details/notes split, key order) + `outline`, with tests.
2. `serve`/`stop` + API (create/update/409/delete-cascade/traversal rejection/log) + `changes`, with tests.
3. `index.html` server mode: render tree → zoom levels → fold → editor → add/delete → polling/conflicts.
4. `export`/`import` + standalone mode (Save, localStorage backup), with a round-trip test.
5. `SKILL.md`, hook, plugin manifests, README, `examples/visual-id`.
6. Dogfood: run a real brainstorm with the skill, export it, and open the HTML in Safari + Chrome.

## Verification
- `python3 -m unittest` passes.
- `serve examples/visual-id`, then in the browser (manually, or via chrome-devtools MCP screenshots):
  - zoom thresholds change the detail level, and fold works;
  - editing and saving updates the `.md`, and add/delete works;
  - an external edit to a file appears highlighted within ~2s;
  - an edit made in the app while the file changed on disk shows the conflict banner.
  - Running `serve` again on the same folder reuses the existing server.
- `export examples/visual-id`, then open the `.html` from disk with no network:
  - the map works, and an edit plus Save downloads a file that reopens with the edit;
  - closing without Save and reopening offers to restore;
  - `import` of the saved file reproduces the folder.
- With the plugin installed:
  - `/ideamap test-topic` creates the folder and opens the app;
  - a short branching conversation produces question/option nodes live;
  - a status change and a note made in the app show up in Claude's next turn (via the hook), and
    Claude's later edits leave the note intact.

