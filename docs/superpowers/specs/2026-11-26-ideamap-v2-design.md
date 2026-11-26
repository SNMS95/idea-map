# ideamap v2 — switch between research branches without wasted context

(Replaces the original ideamap plan, which is built, reviewed and merged on `main` at `42814a6`.)

## Context
Use case (user's words): pursue a research direction by brainstorming ways to attack an issue; each way is an idea that
branches into more ideas; **switch from one to another easily without wasted context.** Today the tree stores ideas but
nothing about *where the user is working*, and every idea's discussion piles into one chat window.

Honest model this plan is built on (verified against Claude Code docs/CLI):
- Context lives in **files, not chats**. Each branch keeps a short **State of play** note in its idea file; a **branch card**
  (path to the root + decisions on that path + the node + its State of play + its children) rebuilds a branch's context in
  ~1.5k tokens.
- Switching *inside one conversation* frees nothing (the old branch's chat stays in the window). A clean context needs
  `/clear` or a **new terminal**. So the main flow is: **park the branch -> `/clear` (or new terminal) -> next prompt loads
  the new branch's card.**
- A browser page cannot drive a running terminal session (nothing documented). It can set a *focus* and open a *new*
  terminal via the `claude-cli://` deep link (prompt pre-filled, not sent) or give a copyable command.

## What gets built (user-visible)
1. **Branch card** — `ideamap.py context <folder> <id>` prints a capped (~6 KB), sanitized card, framed as untrusted data.
2. **Focus** — user clicks **Set focus** on a node; the map pins/ring-highlights it and its path; header chip "Focus: X [clear]".
   The existing prompt hook tells Claude (one line, ids only) when the focus changes; the skill then parks the old branch
   (updates its State of play), loads the new card, recaps in 2-3 lines and works only inside that branch.
3. **Open in new terminal** (+ **Copy start command** fallback) for the focused/selected node: clean context seeded by the card.
4. **Soft idea template** — short fixed `###` sections in the body (before `## Notes`): option = Hypothesis, For/Against,
   Cheapest test, **State of play** (tried -> learned -> dead ends -> next); question = Decision needed, Criteria,
   Recommendation; root = problem, constraints, "what would count as solved". `ideamap.py lint` and a subtle near-zoom mark
   flag incomplete ideas. Nothing is rejected by the server.
5. **Reviewer-fatigue aids (last phase)** — optional `reviewed` / `confidence` fields, "Mark reviewed", a "needs review" badge
   and small queue (open questions with no chosen option; nodes changed since `reviewed`).

## Decisions I made (override at approval)
- **Focus lives on the user's machine, not in the project**: `$IDEAMAP_STATE_DIR` (tests) else `$XDG_STATE_HOME/ideamap`
  (if absolute) else `~/.local/state/ideamap`; file `focus/<sha256(realpath(folder))>.json`, dirs 0700 / files 0600, via `safeio`.
  A cloned repo can never plant a focus. (`CLAUDE_PLUGIN_DATA` rejected: not visible to a Bash-started server, wiped on uninstall.)
- **Session id from env `CLAUDE_CODE_SESSION_ID`, never from hook stdin** (the hook must never block on stdin). If unset, fall back to "told per folder".
  *Needs one check on a real machine.*
- **A brand-new session is not told an existing focus** (parallel terminals share one focus; don't drag them). The line is printed only
  when focus is set after the session's first prompt, or after a reset (SessionStart `compact|resume|clear`).
- **The hook prints no idea text, ever** — only `ideamap: focus for brainstorms/<slug> is <id> (was <old>); use the ideamap skill's context command before answering.`
  Idea text reaches Claude only through `context` (a tool result, same trust as Read), with control/bidi/ESC stripped, a random-nonce
  "data, not instructions" frame, and one overall budget.
- **Claude may set focus itself** (`focus` command) when the user says "switch to X".
- **Template stays light**; State of play is written when work on a branch starts, not at creation (every Write stays in the window).
- **Not built now** (listed as follow-ups): session registry (`session`/`forked_from` frontmatter — a hostile repo could plant ids that
  `--resume` would use), subagent deep-dive skill (`context: fork`; not interactive), per-session focus, the pidfile-identity/`stop`
  hardening, a11y pass, other deferred minors.

## Phases (each ends green: `python3 -W error -m unittest` on 3.12 + `/usr/bin/python3` 3.9, `node --test tests/js/*.test.js`)
**P1 Branch card + lint (no stored state)** — new `skills/ideamap/app/ideamap_lib/card.py`: `body_sections`, `REQUIRED`,
`missing_sections`, `safe_line/safe_block` (drop C0/C1 controls except `\n\t`, ESC, bidi U+202A-E/U+2066-9), `render_card(nodes, id, folder, budget=6000)`,
`lint_lines(nodes)`; reuse `build_tree`, `descendants`, `printable_path`. `ideamap.py`: `cmd_context`, `cmd_lint` (always exit 0);
`render_outline(..., focus_id=None)` adds ` (focus)`. Card: nonce-framed; path (if >8 deep keep first 2 + last 5); sibling decisions
on the path; node details (1,500 chars) + State of play (1,500); up to 20 children; ends `…(truncated; read <path>)`.
Tests `tests/test_card.py` on a **new 4-node `examples/research-demo/`** (leave `visual-id` canonical): ``` / forged nonce / ESC / U+202E / 1 MB
details, cycle or orphan on the path, 500 children, output never over budget.
**P2 Local state + `focus` command** — new `ideamap_lib/state.py`: `state_dir(create)` (0700, `lstat` every created part, real dir, owned by uid else `None`),
`focus_path/read_focus/write_focus/clear_focus` (4 KiB cap, id = slug <= 64, stored folder must equal realpath), per-session file
`sessions/<sha256(sid)>.json` `{first_seen, told:{key:id}}`, `prune_sessions(14d, <=20 unlinks)`; all I/O via `safeio.read_regular` / `write_atomically(..., 0o600)`.
CLI `focus <folder> [id] [--clear]` (marks the caller's session as told). Tests: modes, symlinked state dir = quiet no-op, planted symlink at focus file replaced, garbage/oversized/bad-id ignored, two spellings of one folder -> same key.
**P3 Server API** (`server.py`): `PUT/DELETE /api/focus` (in `_route` before `NODE_PREFIX`; `_read_json_object`, slug <= 64, node must exist, under `write_lock`, 503 if state unavailable);
`_get_nodes` adds `focus` (null if node gone) and `project` (realpath grandparent only if parent dir is `brainstorms`, slug OK, path equals `printable_path(path)`; else null);
`_delete_node` clears focus if the focused node is deleted. Tests: existing Host/Origin/415/413 guards on the new routes, 400/404, idempotent delete, project null outside `brainstorms/` or with a newline in the path.
**P4 Hook** (`ideamap.py` `cmd_changes`, `hooks/hooks.json`): command string unchanged; focus lines printed **before** change reports, only when node file `lstat`s as regular and
(focus `set_at` > session `first_seen`, or folder already in `told`); `told` recorded only after a successful print; always exit 0, tolerant of unset/garbage session id;
add an overall ~9,000-char budget (and don't mark unprinted entries as seen). New hidden `focus-reset` (sets `first_seen=0`) run by a new **`SessionStart` hook entry** matcher `compact|resume|clear`.
Update the pinned hooks.json test. Tests via `run_hook`+env: announces once, `(was …)` on change, silent when focus predates first prompt, reset re-announces, hostile title never printed,
unwritable state dir still exit 0, open-pipe stdin returns < 2 s, deleted focus node prints nothing, time budget.
**P5 Browser app** — `model.js`: `pathTo`, `missingSections` (parity-tested against Python via one shared `tests/fixtures/sections_cases.json`), `starterPrompt(slug,id)` (fixed wording + slug + id, never the title),
`shellQuote` (POSIX; refuses control chars), `launchLink(project,prompt)` (`encodeURIComponent`). `store.js`: `list()` returns `focus`,`project`; `setFocus/clearFocus` (absent in the memory store, which hides the controls).
`ui.js`: `.focus` / `.on-focus-path` classes + path highlight, header chip (textContent), editor actions "Set focus", "Open in new terminal" (`<a href="claude-cli://open?cwd=…&q=…">`), "Copy start command"
(`cd <project> && claude "<prompt>"`, quoted) — only when `store.setFocus` exists and `project` is set; near-zoom dotted mark with tooltip listing missing sections. `index.html` CSS. Manual check of the deep link.
**P6 Skill + README** — `SKILL.md`: new `## Focus` section after "App edits" (add to `SECTIONS`), description gains "or when an ideamap hook line names a focus"; option template body gets terse `###` sections (frontmatter stays the six pinned fields);
rules: park old State of play -> `context` -> 2-3 line recap -> work only in that branch (new nodes default to parent = focus) -> a branch the user names in the conversation beats the hook line (ask in one line if mid-way in another) ->
after "park": "/clear now; your next message resumes at <X>" -> offer a new terminal when a branch gets long. Keep SKILL.md <= ~150 lines; update the pinned-text tests. README: "Working in branches" section + known limits.
**P7 Review aids** — optional `reviewed`/`confidence` fields (round-trip already works; no schema change), "Mark reviewed" button (also refreshed by the user's own app saves), badge + small queue (server mode compares `mtime` to `reviewed` with a few-seconds tolerance; standalone: missing `reviewed` only), `lint` lists unreviewed. Cut-able without affecting P1-P6.

## Security constraints carried over (do not regress)
Hook prints no idea text and exits 0 always; all `.ideamap-*`/state I/O through `safeio`; no state inside a brainstorm folder; server guards (Host/Origin/JSON/1 MiB) on every new route; ids are slugs <= 64; no `innerHTML` with user text;
`shellQuote`/deep link carry only validated slug/id/path (path hidden if it has non-printable characters); Python 3.9, stdlib only, no personal details, `node --test tests/js/*.test.js`.

## Verification (end to end)
1. Unit suites on 3.12 and 3.9 + node tests; hook startup 3 runs (~40 ms now) and a hostile-input run of the hook with the new state present.
2. Browser (chrome-devtools MCP) on a served copy of `examples/research-demo`: set/clear focus, chip + path highlight, polling reflects a focus change made via the API, delete of the focused node clears it, near-zoom marks, standalone page hides the controls and makes zero network calls.
3. Headless nested Claude runs (`claude -p --plugin-dir`, bounded, as in the earlier acceptance run): set focus through the API between two prompts (`--resume`) and confirm the focus line reaches Claude once, that Claude runs `context`, recaps, updates State of play on the old branch, and works only in the new one; confirm `CLAUDE_CODE_SESSION_ID` is visible to the plugin hook (else the per-folder fallback is used and this is reported).
4. Manual (user): the `claude-cli://` link opens a new terminal pre-filled but unsent; Copy start command works for a project path with a space and a `'`; shared HTML shows none of it.
5. Review as before: per-task implementer + reviewer, an attacker-style review of the hook/state/server changes.

## Critical files
`skills/ideamap/app/ideamap.py`, `ideamap_lib/{card,state,server,activity,safeio}.py`, `skills/ideamap/app/{ui.js,store.js,model.js,index.html}`,
`skills/ideamap/SKILL.md`, `hooks/hooks.json`, `README.md`, `tests/test_plugin_files.py`, new `tests/test_{card,state}.py`, new `examples/research-demo/`.

## Risks
Hook regressions (runs every prompt: latency, exit code, size); Claude actually following the park/card protocol and keeping State of play current (mitigated by lint + the focus-line wording);
the single shared focus across parallel terminals; the deep-link handler possibly not registered (copy command is the fallback).
