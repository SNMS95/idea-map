# ideamap v3 — design: a readable map, plain vocabulary, honest handoffs

Status: approved by the user on 2026-11-28 (plan mode, after real testing of v2). Builds on v2 (`feat/ideamap-v2`, fa7fbf3).

## Why
The user ran a real brainstorm (27 ideas, ~100-150 character summaries) and found the app hard to read and the vocabulary unclear:
summaries do not fit the editor or the cards; zoom does little; the symbols on the map are unexplained and there is no legend; "State of play" is
unclear and there is no obvious place for the work done on an idea; a new terminal started from the app lacks the ideamap plugin and does not say which idea
it is about; options Claude proposes in chat are not recorded or announced; "focus" is not explained; colours do not show an idea's state (26 of 27 ideas were `open`).

## Goals
1. A map that can be scanned: cards show the **title only**; the explanation (summary) appears when an idea is selected and at higher zoom; zoom is effective.
2. States visible at once: **Stage** colours (derived), a **Confidence** colour mode, a **legend** that explains every mark and can highlight matching ideas, a help panel in plain words.
3. A clear place for work: **Work log** (the renamed State of play: a short rolling summary of past actions, to keep context small) and a dated **History** log (with the git commit when the project is a git repo).
4. A new terminal that works and says what it is about: plugin handling and the idea's title in the buttons, the starter prompt and the session name.
5. Claude records every option it proposes in the map in the same turn and says so; the app flags unseen ideas as NEW.

## Non-goals / anti-goals
No new frontmatter fields or statuses; no per-node variable card heights; no history in the shared HTML export; no server-side "seen" state; Claude never sets `confidence` or `reviewed`;
no automatic summarising of history (the Work log is written by Claude when the picture changes, not on a schedule); the hook output format does not change; nothing becomes a security regression of v1/v2.

## Decisions
User-confirmed: switchable colour (Stage default | Confidence) with a legend that highlights on click; Claude adds all proposed options as `open` and tells the user; Work log (renamed State of play, rolling summary) **plus** dated history,
logging the git commit when a git repo is used; confidence is set only by the user.
Controller decisions (open to override):
- **Stage** is derived: option/other: `not-started` (open, no Work log), `in-progress` (open, non-empty Work log), `chosen`, `rejected`, `parked`; topic: `topic`;
  question: `rejected`/`parked` by status, else `decided` (status chosen or a chosen child), else `needs-decision` (has children, none chosen), else `not-started`.
  Confidence colours: high green, medium yellow, low red-orange, not set grey outline.
- **Work log** = heading `### Work log`; the legacy heading `### State of play` is read everywhere (Python and JS identically); new writes use the new heading (a legacy heading is renamed when Claude next edits that idea).
- **History** = `<folder>/history/<id>.md`, one line per entry `- YYYY-MM-DD HH:MM · <commit or "no commit"> · <text>`; written only by the `log` command (never through the app's API); a subfolder is invisible to the loader (`nodes.py` globs `*.md` in the folder only);
  the card and hook never include it (only a count and the date of the latest entry); 200 KiB cap per file; entry text <= 300 characters, sanitised.
- **Git**: read-only plumbing with hardening (`-c core.fsmonitor=false`, `--no-optional-locks`, no pager, 3 s timeout); any failure just omits the commit.
- **Starter prompt** now carries a sanitised title: `Continue the idea map brainstorms/<slug> on branch <id> ("<title>"): use the ideamap skill's context command and pick up from its Work log.` (title omitted when empty after sanitising). This reverses the v2 rule "never the title";
  the prompt is visible before Enter and the title is capped at 60 characters. The copy command adds `--plugin-dir '<plugin root>'` and `-n '<title>'`.
- **Card sizes**: titles wrap to two lines at every level (a longer title ends with "…"); one fixed height per detail level: 44 at the titles level (up to 2 title lines), 72 at the summary and notes levels (up to 2 title lines + 2 summary lines); vertical spacing 56 -> 82 (a 10-unit gap between cards); the selected card shows a "peek" (raised group, whole title up to 3 lines and summary up to 5 lines; on screen it stays between its 100% and 130% size and takes at most 60% of the map's width).
- **NEW** is browser-side only (`localStorage["ideamap:seen:<slug>"]`): the first visit records everything as seen; selecting an idea clears it.
- SKILL.md line budget 150 -> 175.

## What is left to the builder
Exact colours (both themes, contrast-checked), zoom constants, thresholds of the detail levels, legend layout and copy, help-panel wording, test fixtures.
