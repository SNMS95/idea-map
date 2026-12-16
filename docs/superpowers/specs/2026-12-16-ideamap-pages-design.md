# ideamap v4: a full page for each idea, and a cleaner map

Status: approved by the user, 2026-12-16. Builds on v3 (`main`, 653394b) and replaces `2026-12-01-ideamap-explanations-design.md`.

## Context

Opening an idea today shows a one-line summary and three terse sections in a crowded right panel: not enough to understand the idea, and too much to look at. You want each idea to open as a full page in a new tab, written like a short proposal in plain language, with simple diagrams, every symbol explained and the work log below. The right panel then only needs a short explanation.

**Your decisions**
- Pages are written **on demand**. When the skill starts, Claude tells you how to ask for one.
- **Remove** the unused features. In your two maps (163 ideas): 0 have notes, 8 have confidence, 13 were marked reviewed.
- **Keep the name** ideamap.
- **Export** is a button that gives the interactive HTML file, full pages included.

This replaces the unapproved draft `2026-12-01-ideamap-explanations-design.md`. The `2026-12-03` handoff draft (a hook that keeps the Work log current) stays separate. It would be a good next step, because the new page shows that log.

## What you will see

**Right panel**
```
OPTION                                 ✓ Saved   ⋯     ⋯ = Open in new terminal, Copy start command,
Share via git                                              Copy install command, Delete…
[open ▾]
One to three plain sentences: what the idea is and
why it matters. (the summary, editable in place)

[ Open full page ↗ ]   [ Ask Claude to write it up ]
[ Set focus ]  [ + Question ]  [ + Option ]
▸ Edit text    (closed; two boxes: Details, Your notes)
```

**Full page** (`/page/<id>`, new tab, prints cleanly to PDF)
```
Map title › parent › idea
Title                 option · open · written 16 Dec, 2 log entries since
In short · Problem · Symbols and terms (table) · How it works (diagram)
What we know (observed / not tested) · For and against · How to test it
Risks and open questions · References
────────────────────────────────
Work log
  What we know now    • Learned …  • Dead ends …  • Next …
  Dated entries       2026-12-11 12:30 · 906a1cd · what was done and found
```

- **The page opens for every idea at once**, even without a write-up. It then shows the summary, the existing sections and the work log, with a note that there is no write-up yet. Your 24 ideas with History are readable from day one.
- **The Work log part is built fresh on each load** from the idea's Work log and History, so it never goes stale. "What we know now" sits at the top of the Work log section, which is how I read your request.
- **"Ask Claude to write it up"** records a request. Claude writes the page on your next message, whatever you say. Typing "expand <idea>" in chat does the same. If a write-up exists, the button reads "Ask Claude to update it".

**Removed**

| Where | Goes | Stays |
|---|---|---|
| Panel | Confidence, Mark reviewed, section boxes, "Edit as one Markdown text", Preview, Work log box, History list | title, status, summary, page, focus, add child, Edit text |
| Header | Review (n), `−`, `+`, Selected | focus chip, **Export**, Fit, `?` (wheel, pinch and keys `+ − 0 F` still zoom) |
| Cards | review dot, confidence bars, dotted "incomplete" ring, "notes: n" | NEW, focus ring and path, `?`, `✓`, struck-through, parked, fold, `⚠`, in-progress half circle |
| Legend | "Colour by" switch, list of marks (moves to the `?` panel) | stage colours with counts; closed by default |

Removing the zoom buttons and moving the marks list go beyond what you picked; say so if you want them kept. `confidence` and `reviewed` values already in your files are left untouched.

## Approaches considered

- **Claude writes an HTML body; the server adds the styling, header and work log. Chosen.** Good diagrams and tables, one consistent look, live work log.
- Claude writes a whole HTML file: every page would look different, repeat the styling and have a stale log.
- Claude writes Markdown: cheapest, but weak for diagrams and equations.

## Design

**Storage.** `<folder>/pages/<id>.html`, body only, first line `<!-- written YYYY-MM-DDTHH:MM:SS -->`. The loader reads only `*.md` in the folder itself, so this subfolder is invisible to it, as `history/` is. Claude creates it with Write and changes it with Edit. Deleting an idea leaves its page file, as it does History.

**New `ideamap_lib/pages.py`**
- `read_page`: `safeio` rules, real directory only, 512 KiB cap.
- `page_parts(folder, node, nodes) -> (top, body, bottom)`: the only place that builds the page. Reuses `card.split_work_log`, `card.body_sections` and `history.read_entries`.
- A small escaping renderer for the compact text (headings, paragraphs, bullets). In the Work log, `Learned` lines come first and the rest keep file order.
- `page_problems(text)`: missing sections, unclosed tags, scripts, or anything loaded from outside.

**Server** (`server.py`)
- `GET /page/<id>`, sent with `Content-Security-Policy: sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'`. A page from a cloned repository therefore cannot run scripts, call the API or load anything. Equations use MathML, which needs no script.
- `POST /api/expand {id}`: calls `activity.log_event(folder, "expand", id)`. The existing prompt hook then prints `- expand brainstorms/<slug>/<id>.md`. Add `expand` to `ACTIONS` and `_CANDIDATE_RE`.
- `GET /api/export`: the same file as the `export` command, as a download. Split `share.export_folder` into build and write.
- `GET /api/nodes` gains `pages` (ids with a write-up). If it is missing (an older server), the app hides the page and Export buttons.

**Export and import** (`share.py`, `model.js`, `store.js`)
- The data block gains an optional `pages: {id: {top, body, bottom}}` for ideas with a write-up; `format` stays 1 and older files still import.
- The shared file opens a page in a new tab as a document of its own (a `blob:` address). Every page carries a policy in its head that blocks scripts and all loading, and its body was cleaned at export. (Changed while building: the first plan was a sandboxed iframe, but a browser prints only the visible part of one.) Saving in the browser keeps the pages.
- `import` checks each body like any untrusted value and restores it through the existing all-or-nothing staging.
- **Privacy:** an exported full page includes that idea's dated log and commit subjects. Today's export leaves History out. The README and the button's tooltip will say so.

**Skill** (`SKILL.md`, at most 175 lines, plus new `skills/ideamap/page-guide.md`, read only when writing a page)
- After giving the map's URL (Start and Open existing), Claude adds one line: `Want an idea in depth? Press "Ask Claude to write it up" on it, or tell me "expand <idea>".`
- On an `expand` line or request: read the idea, its `context` card and the sources it cites, write the page, run `lint <folder> <id>`, and give the link. More than three requests at once: ask first.
- **The guide holds** the section list for options, questions and the topic; the style classes; one worked example with a diagram; and these rules:
  - plain words and short sentences, for a reader who was not in the chat
  - every symbol and abbreviation in the table before it is used
  - assumptions stated; each claim marked observed, hypothesis or proposal
  - "data insufficient to conclude" rather than a guess
  - 1 to 3 simple inline SVG diagrams with captions
- Summaries become one to three plain sentences. Writing a page also rewrites a jargon-heavy summary. No bulk rewrite of old ideas.
- History entries may be 600 characters instead of 300 (3 of your 32 were cut short).

## Steps

Built test-first in a separate git worktree on branch `ideamap-v4`. Your live map runs straight from this checkout, so editing here would change it under you. One commit per step.

1. **Set up.** Carry over the pending Safari zoom fix as its own commit. Save this design as `docs/superpowers/specs/2026-12-16-ideamap-pages-design.md` and mark the 1 December draft as superseded.
2. **Clean-up.**
   - `ui.js`, `index.html`, `model.js`: the removals above. Keep `splitDetails` and `joinDetails`, which the save-conflict merge uses.
   - `card.py`, `server.py`: `needs_review`, the confidence line, `only_reviewed_differs`.
   - The vendored `marked` library, which only Preview used, and the tests for all of these.
3. **New panel**: the layout above, the `⋯` menu and "Edit text". Autosave, conflict and deleted-on-disk behaviour stay as they are.
4. **Pages**: `pages.py`, `/page/<id>`, `/api/expand`, `lint` for pages with an optional id, and the panel buttons.
5. **Export button**, and pages in export, browser Save and import.
6. **Skill, page guide, README.**

## Verification

- **Automated:** `python3 -m unittest` and `node --test tests/js/*.test.js` (green today: 796 and 189). New tests cover:
  - hostile page bodies (scripts, unclosed tags, symlink, named pipe, oversized)
  - page headers, and escaping of titles and log text
  - export, browser Save and import round trip with pages, and importing an old export
  - the exact hook line for `expand`, and the new app against an old server
- **In Chrome**, on a copy of a real map (never the original): the panel, an idea with and without a write-up, the request button, print preview, dark mode, Export, and the exported file with no network requests or console errors.
- **With real Claude runs**, on the copy: the tip appears at start; a button request and "expand <idea>" each produce a page that passes `lint`. I'll show you the first page so you can judge the writing before merging.
- **Not covered:** Safari and Firefox, unless you want them checked.

After merging, restart your running map server (`stop`, then `serve`) so it picks up the new routes.
