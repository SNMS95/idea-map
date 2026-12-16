# ideamap — explanations and a full-document view

Status: superseded by `2026-12-16-ideamap-pages-design.md` (never approved). Draft of 2026-12-01. Builds on v3 (`main`, 653394b).

## Why
The user opened an idea and could not understand it from its file: the summary is one line and the three template sections are
20-30 words each (the skill says "one to three lines each: what you Write stays in the context window, so terse is the point").
The terseness protects Claude's context, but the user needs something to read. Two requests:
1. A button that shows the whole document of an idea in one readable page.
2. A fuller **Explanation** of each idea, written for the user and **never loaded into Claude's context**. The idea file stays compact.

## Goals
- "View full document" in the editor: one read-only, formatted page with everything about the idea.
- Claude writes an Explanation for every new idea in the same turn, and catches up on old ones when the user focuses them.
- The Explanation never reaches Claude's context by reading: not through the card, `outline`, the prompt hook, or a routine Read/Edit of the idea file.

## Non-goals
No new frontmatter field or status; no change to the idea template, the card's content (one marker line aside), or the prompt hook's output;
the Explanation is not editable in the app (the user's own text goes in Notes) and not in the shared HTML export (as History; easy to add later);
no bulk rewrite of existing ideas; no automatic summarising.

## Decisions
User-confirmed: the Explanation is for the user to read; the context keeps the compact description; fuller at creation, plus a catch-up for existing ideas when focused (flagged by `lint`).

Controller decisions (open to override):
- **Storage: a sidecar** `<folder>/explanations/<id>.md`, not a section of the idea file. Claude's Edit tool must Read a file before editing it, so a section
  inside the idea file would enter the context on every Work-log refresh or status change. A subfolder is invisible to the loader (`nodes.py` globs `*.md` in the folder only), as `history/` is.
- **Writer: `ideamap.py explain <folder> <id>`**: Markdown on stdin (a quoted heredoc), replaces the file atomically through `safeio` (no symlinks, regular files only).
  The idea must exist and not be the root; empty text is refused; cap 32 KiB. Claude never reads the file (no Read needed to replace it); a revision is a new whole text.
  Honest cost: the text passes through Claude's context once, when written, and is never read back.
- **Reader: `GET /api/explanation/<id>`**, GET only, the same Host/Origin guards as history; `{ "text": "..." }`, or `{ "text": null }` when there is none.
- **Card and lint**: the card prints one line `Explanation: none yet` only when an idea has none (nothing when it has one); `lint` lists `<id>: no explanation` for each idea but the root.
  The prompt hook is unchanged.
- **What an Explanation is**: written for someone who was not in the conversation; plain words, 80-250 words, short paragraphs (Markdown allowed, a short list at most, no headings, no frontmatter);
  what the idea is, how it would work, what its terms mean, why it was proposed and what to watch for; no claims beyond what is known. Options and questions both get one.
- **The page**: a "View full document" button in the editor header next to the file name. A read-only overlay with the same locked-down renderer as Preview (sandboxed iframe, no scripts, no network).
  Order: title; kind, status, stage, confidence; summary; Explanation (or "No explanation yet: ask Claude to explain this idea"); the details sections; Work log; Notes; History (newest first, server mode).
  It shows the editor's text as it is now, unsaved edits included (as Preview does). Esc or Close shuts it and focus returns to the button.
  In an exported page there is no Explanation or History; the page says so.
- **Skill rules** (SKILL.md stays under its 175-line cap): after creating ideas, one `explain` call per new idea in the same turn; never Read `explanations/`; when the user focuses an idea that `context` marks `Explanation: none yet`, write it first.

## Approaches considered
A fuller at creation; B on demand only; C = A plus a catch-up for existing ideas (chosen by the user). A section inside the idea file was rejected (above).

## Tasks
1. Python: `explanations.py` (write/read with the safeio rules), the `explain` command, the API route, the card line, `lint`; tests (symlinked folder, FIFO, huge, hostile text, root refused, empty refused, hook output byte-identical).
2. App: the button, the overlay, a pure `Model.documentHtml(...)` that the tests pin; the hostile-text cases; old-server fallback (a 404 hides the Explanation part quietly).
3. SKILL.md and README rules, pinned by tests; acceptance: a headless run that proposes options and writes explanations, and a browser check on a scratch copy of the user's tree.

## Left to the builder
Page styling and exact wording, the stage colours' reuse, test fixtures.
