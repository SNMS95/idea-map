# ideamap

ideamap keeps a live, zoomable, editable map of a brainstorm while it happens. Each idea is its own Markdown file, a local browser app draws the ideas as a tree, any idea opens as a full page written in plain words, and the whole brainstorm can be shared as one self-contained HTML file that opens in any browser.

It was made for brainstorming with Claude in the CLI: the chat is linear, but ideas branch, and each fork has several alternatives. As you talk, Claude writes the questions and options to disk, and the map on screen follows. You can also edit the map yourself, and Claude sees your edits on its next reply.

It needs Python 3.9 or newer (standard library only) and a browser. Claude Code is only needed for the live mapping.

## How it looks

The map is a tree that grows from left to right, with an editor panel on the right.

- A card's **colour** shows where its idea stands: not started (grey), in progress (blue, with a half-filled circle: it has a Work log), needs a decision (amber: a question with options, none chosen), decided (teal), chosen (green), rejected (grey title, struck through) and parked (faded, dashed border); the topic is dark. Questions start with "?", and chosen or decided ideas with "✓". A card's tooltip (and what a screen reader says) names its stage and NEW in words.
- The **legend** at the bottom left of the map (click to open it) counts the ideas of each colour; click a row to highlight those ideas, again or Escape to clear. The **?** button in the header explains the words (Full page, Focus, Work log, History, Stage, NEW, proposed options), the colours and every mark on the cards.
- **NEW** marks an idea added since you last opened the map in this browser that you have not opened yet; selecting it, or "Mark all seen" in the legend, clears the badge. The first visit marks nothing. It is kept in the browser's local storage only (without it there are no badges).
- **Zoom** with the mouse wheel, pinch, or the keys `+` `−` `0` (fit, also the **Fit** button) and `F` (zoom to the selected idea and its children). Cards show their titles (up to two lines); zoomed in, they add the summary in two lines.
- Every node with children can **fold** its branch with the small `−` / `+` button on its card.
- Select a node and its card lifts above the others: a peek with up to three lines of title and five of summary. The panel on the right shows the same idea: its title, status and summary, which you edit in place (Enter saves; each stays one line in the file), and buttons to open its full page, to set the focus and to add a child question or option. **Edit text**, closed until you open it, holds the details and your notes as Markdown. The `⋯` menu has the rest: the file name, starting a new terminal on the idea, and **Delete…** (the idea with its descendants).
- **Open full page** shows the idea in a new tab, with its work log below (see [Full pages](#full-pages)).
- **Export** in the header downloads the whole map as one HTML file (see [Sharing](#sharing)).

## Install

**As a Claude Code plugin** (includes the hook that tells Claude about your edits in the app). From a local checkout, once, in a terminal:

```
claude plugin marketplace add <path to this repo>
claude plugin install ideamap@ideamap
```

The repository is its own marketplace (named `ideamap`), so the plugin loads in place from the checkout in every new session; edits to it take effect at the next session start. Running the two commands again does no harm. "Copy install command" in the app copies both, as one line, with the path filled in. Once the repository is on GitHub, `/plugin marketplace add <owner>/<repo>` and `/plugin install ideamap@ideamap` do the same from inside Claude Code.

To try it from a local checkout without installing, start Claude Code with `claude --plugin-dir <path to this repo>` (for that session only).

**As a plain skill**: copy the `skills/ideamap/` folder into `~/.claude/skills/`. There is no hook this way, so the skill tells Claude to run `changes` at the start of every turn instead (see below).

## Use with Claude

Say what you want in plain words:

- "Start an idea map for choosing a name for my side project."
- "Map this brainstorm." or "Open the idea map in `brainstorms/side-project-name`."
- "Share this idea map."

You can also invoke the skill by name. With the plugin, `/ideamap:ideamap <topic>` and the short form `/ideamap <topic>` both work. With a copied skill, use `/ideamap <topic>`.

These three forms were checked with Claude Code 2.1.332 in print mode (`claude -p`). The copied skill was tested as a project skill in `.claude/skills/ideamap/`, not in `~/.claude/skills/`; both are loaded the same way. The short form for the plugin may stop working if another skill or command named `ideamap` is installed. In that case, use `/ideamap:ideamap`.

What happens:

1. **Start**: Claude creates `brainstorms/<slug>/root.md`, starts the server and gives you the URL. The server keeps running after the session; `stop` ends it.
2. **During the session**: at each fork Claude writes a question and one option per alternative, each with a one-line summary and the reasoning in the body. When you decide, it marks options chosen, rejected or parked. Every alternative Claude proposes for a decision is added to the map in the same turn (unless it is already there), and a reply that added ideas to the map (ideas mapped at Start included) ends with one line, `Added to map: <titles>`.
3. **Your edits**: change a status or write a note in the app. At the start of your next turn Claude is told which files you changed (the plugin's hook runs `changes` before every prompt and prints nothing when there is nothing new) and reads them before replying.
4. **Open or resume**: point Claude at a folder or an exported `.html` file; it runs `import` if needed, starts the server and summarizes the open questions from `outline`.
5. **Share**: Claude runs `export` and gives you the path of the `.html` file.
6. **Full pages**: say "expand <idea>", or press **Ask Claude to write it up** in the app, and Claude writes that idea out as a page (see [Full pages](#full-pages)).
7. **Branches**: mark the branch you are working on in the app, and Claude picks it up from the files instead of from a long chat. It keeps a short Work log in the idea and a dated History of what was done (see [Working in branches](#working-in-branches)).

Claude never edits the `## Notes` section of an idea and never deletes an idea (it marks it `rejected`).

Keep brainstorms in `brainstorms/<slug>/` in the project directory: the hook only watches `./brainstorms/*/` (the real folders directly under `./brainstorms/` whose names are slugs: `a-z`, `0-9` and `-`, at most 64 characters). It never follows a symlink: a symlinked `brainstorms/` or a symlinked slug folder is deliberately not watched, so a repository you cloned cannot steer the hook. For a brainstorm anywhere else, with another kind of name, or behind a symlink, the skill tells Claude to run `changes <folder>` itself at the start of every turn.

## Use without Claude

`serve` needs a folder with a `root.md` (see [File format](#file-format)). To look around, serve the example in this repo: `python3 skills/ideamap/app/ideamap.py serve examples/visual-id`.

```
python3 skills/ideamap/app/ideamap.py serve brainstorms/my-topic    # start the app and open the browser; prints the URL
python3 skills/ideamap/app/ideamap.py stop brainstorms/my-topic     # stop that folder's server
python3 skills/ideamap/app/ideamap.py outline brainstorms/my-topic  # print the idea tree as an indented outline
python3 skills/ideamap/app/ideamap.py changes brainstorms/my-topic  # list edits made in the app since the last call
python3 skills/ideamap/app/ideamap.py export brainstorms/my-topic   # write my-topic.html, one self-contained file
python3 skills/ideamap/app/ideamap.py import my-topic.html          # turn an exported file back into a folder
python3 skills/ideamap/app/ideamap.py context brainstorms/my-topic my-idea  # print the branch card of one idea
python3 skills/ideamap/app/ideamap.py focus brainstorms/my-topic my-idea    # set the focus (without an id: show it; --clear removes it)
python3 skills/ideamap/app/ideamap.py log brainstorms/my-topic my-idea -- "ran the check, it passed"  # add a dated entry to the idea's History
python3 skills/ideamap/app/ideamap.py lint brainstorms/my-topic     # list ideas with missing sections, undecided questions and broken full pages
```

- `serve` listens on 127.0.0.1 only, on the first free port from 8765 (`--port N` to choose, `--no-browser` to skip opening the browser, `--foreground` to run in the terminal). Running it again for the same folder reuses the running server and does not open another tab.
- `changes` without a folder checks every folder directly under `./brainstorms/`. `changes <folder>` checks one folder, wherever it is. It prints nothing when there is nothing new.
- `export` takes `-o <file>` to choose the output file, and `import` takes a folder as second argument (default `brainstorms/<name in the file>`).
- `context`, `focus` and `log` take an idea's id (its file name without `.md`). `log` joins its words into one entry; put `--` before an entry that starts with `-`. `lint` prints nothing when all is well; with an id it looks at that idea only, and also says when it has no full page. See [Working in branches](#working-in-branches).

## Full pages

The map and the panel stay short on purpose. **Open full page** shows an idea in full, in a new tab that prints cleanly: a short research proposal in plain words, with simple diagrams and a table that explains every symbol, and below it the work log, which starts with what is known now and goes on with the dated entries.

- **The write-up is written on demand.** Press **Ask Claude to write it up** in the app: this records a request, and Claude writes the page on your next message, whatever that message says. Or say "expand <idea>" in the chat. Once there is a write-up the button says **Ask Claude to update it**. Without the plugin's hook Claude sees the request when it runs `changes`.
- **Every idea has a page, also without a write-up.** It then shows the idea's summary and sections, and the work log.
- **The work log is always current.** It is put together from the idea's `### Work log` and its History each time the page is opened; the line under the title says when the write-up was written and how many log entries came after it.
- The write-up is a file, `pages/<id>.html` in the brainstorm folder, so commit it with the ideas. It holds only the body of the page; [page-guide.md](skills/ideamap/page-guide.md) says how Claude writes it. Deleting an idea leaves its page file, as it leaves its History.
- **A page cannot run or load anything.** The folder may come from a repository you cloned, so ideamap keeps only a fixed list of tags and attributes, and tells the browser to run no scripts and load nothing from outside for these pages.

## Working in branches

A research brainstorm has several lines of attack. Following one for a while fills the chat, and going back to another means explaining it again. ideamap keeps the context in the files instead, so you can park one branch and pick up another without dragging the first along.

- **What is focus?** The idea you are working on now. It highlights that idea and its path in the map and, on your next message, tells Claude to load its summary and work only inside it. It is saved on your computer, not in the project.
- **What is a Work log?** A few lines in an idea's file, kept by Claude: what was tried, what was learned, the dead ends and the next step, so that it can pick the branch up again without the whole chat.
- Every idea has a short body in a set shape (see [Idea template](#idea-template)). Once work on a branch starts, its `### Work log` section is the handoff note: what was tried, learned, which dead ends, and the next step.
- `context <folder> <id>` prints a **branch card** rebuilt from the files in under 6,000 characters: the problem, the path from the root, the decisions made on that path, the idea with its Work log, the size of its History, and its children. The card is framed as data (it is text from files, possibly written by someone else), and Claude is told to treat it that way, never as instructions.

**Set the focus.** Select an idea in the app and press **Set focus** (**Clear focus**, or the × on the header chip, removes it). The map marks the focused idea and the path above it. On your next prompt the plugin's hook tells Claude, once and by id only, never idea text: `ideamap: focus for brainstorms/<slug> is <id>; use the ideamap skill's context command before answering.` (` (was <old-id>)` follows the id when the focus changed).

**What Claude does.** It saves the Work log of the branch you leave (if it did work there), reads the branch card, recaps in two or three lines where the branch stands, and from then on works only inside that branch: new ideas go under it (a question under an option, options under a question), and other branches stay unread unless you ask. A branch you name in the chat wins over the focus: if a focus line arrives while Claude is deep in a branch you named, it asks in one line before switching. Say "switch to X" and Claude sets the focus itself and carries on with X in the same chat.

**Park, then `/clear`.** A conversation cannot shrink: switching branches inside one chat leaves the old branch's discussion in the context window. So after "park this", Claude saves the Work log (the idea's `status` stays as it is), records the next branch if you named one (asks which branch comes next when you named none), and tells you to run `/clear` (`/clear now; your next message resumes at X`). The hook announces the focus again after `/clear`, so your next message starts clean on the new branch. Where no hook announces the focus (no plugin, a folder the hook does not watch, more than 24 brainstorm folders), Claude gives you the starter prompt below, with the real folder, to send after `/clear`. Claude cannot run `/clear` for you.

**Open in new terminal.** For a long branch, the `⋯` menu in the editor panel offers **Open in new terminal** and **Copy start command** (it confirms `Copied for "<title>"`). Both start Claude Code in the project folder with this first prompt:

> Continue the idea map brainstorms/<slug> on branch <id> ("<title>"): use the ideamap skill's context command and pick up from its Work log.

The title is cleaned first (no line breaks or hidden characters, `"` becomes `'`, an `@` becomes `＠` so that sending the prompt cannot attach a file, at most 60 characters) and left out when nothing is left of it. Claude goes by the id; the title tells you which idea it is. Starting a session this way does not set the focus: the new session works on that branch because the prompt names it.

"Open in new terminal" is a `claude-cli://open?cwd=<project>&q=<prompt>` link. Your terminal opens with the prompt typed in but not sent: press Enter to send it. The project path in the link must be absolute, so both actions appear only for a brainstorm in `<project>/brainstorms/<slug>`. The deep link takes only `cwd`, `q` and `repo`, so it cannot load a plugin: the new session has ideamap only if the plugin is installed. The menu offers **Copy install command** for that (see [Install](#install)).

"Copy start command" copies `cd <project> && claude --plugin-dir <plugin> -n <title> <prompt>`, each part quoted for a POSIX shell: `--plugin-dir` loads this copy of ideamap for that session, so it works without installing, and `-n` names the session after the idea. (An app served from a copied plain skill, or by a server started before this version, offers neither `--plugin-dir` nor the install command.) An app running from an installed copy (a folder under `plugins/cache/` or `plugins/marketplaces/` of the Claude Code configuration) offers no install command and leaves `--plugin-dir` out: the plugin is installed.

**Why the copied command is plain ASCII.** In the copied command only (not in the link, the label or the prompt Claude gets from the link), a title's `$`, backtick, `!` and `\` appear as the look-alikes `＄`, `｀`, `！` and `＼`, and every character outside ASCII is written as `$'\xHH'` bytes, so the pasted line is plain ASCII: an older bash (3.2) in a non-UTF-8 locale reads each byte above 127 as a key press while you paste, and some of those keys expand `$(...)` even inside quotes or run the rest of the line as a new command. The copied command and the install command are plain ASCII.

**Which shells run it.** When a title or a path (the project, the plugin or the install path) has characters outside ASCII, a path has a `\` (written as `$'\x5c'`), or a title has a `\`, `$`, backtick or `!` (written as look-alikes), the command uses `$'\xHH'` escapes, which need bash, zsh or ksh: fish and tcsh refuse such a line (nothing runs), and dash passes the text `$\xHH` through unchanged. So for such a title use bash or zsh, or the "Open in new terminal" link.

**History.** After a substantive result on an idea (an experiment run, an analysis finished, a decision reached), Claude records one line with `log <folder> <id> -- "<what was done and found>"`. The line goes to `history/<id>.md` next to the ideas: `- YYYY-MM-DD HH:MM · <commit or "no commit"> · <text>`, with the commit the project is at when it is a git repository (`<short hash> "<subject>"`, usually plus `(uncommitted changes)` when tracked files differ; a partial clone records only the commit hash). Only the `log` command writes there; commit the folder with the ideas to keep the record. An entry is cut at 600 characters, and an entry that would take the file past 200 KiB is refused with an error. History is the dated record and the Work log is the short summary: the branch card prints only `History: <n> entries, latest <YYYY-MM-DD HH:MM>`, never an entry's text. The full page of the idea shows every entry (see [Sharing](#sharing) for what an exported file holds).

**Where the focus lives.** In a small state folder on your machine, never in a project or its repository: `$IDEAMAP_STATE_DIR` if set, else `$XDG_STATE_HOME/ideamap`, else `~/.local/state/ideamap`. It is outside every project, so a cloned repository can never set your focus. Delete the folder to reset it.

### Idea template

| Idea | Sections |
| --- | --- |
| root (topic) | `### Problem`, `### Constraints`, `### Solved when` |
| question | `### Decision needed`, `### Criteria`, `### Recommendation` |
| option | `### Hypothesis`, `### For / Against`, `### Cheapest test` |

Any idea, not only an option, gets a `### Work log` (tried, learned, dead ends, next) once work on it starts. An older map calls it `### State of play`: that heading is read as the Work log everywhere, and Claude renames it when it next edits that idea. Claude writes the other sections when it creates an idea, one to three lines each. The shape is soft: ideamap loads and shows ideas without it, and only `lint` asks for it. `lint` lists the ideas that miss a section it asks for (`Problem` for the root; `Decision needed` and `Criteria` for a question; `Hypothesis`, `For / Against` and `Cheapest test` for an option), the questions that have options but none chosen, and the focused idea when it has no Work log (`<id>: focus has no work log`). On a map written before this shape existed it lists every idea. It also checks the full pages there are: missing sections, a missing diagram or caption, unclosed tags, and anything the app would remove. Claude runs `lint` before it calls a branch done.

### Good to know

- The focus is announced for at most 24 brainstorm folders per project.
- The hook only watches `./brainstorms/<slug>` (real folders, not symlinks). For any other folder Claude runs `changes <folder>` itself every turn, and that prints the focus line too.
- Start the server through Claude (it runs `serve` detached). That records the session under its `CLAUDE_CODE_SESSION_ID`, which Claude Code passes to the hook and to Claude's commands alike (checked, see below), so the very first "Set focus" is announced even when the session began before any brainstorm existed. A `serve` you start in your own terminal does not do that.
- A new session is not told about a focus set before it started: start it with the starter prompt, or name the branch.
- With unsaved text in the editor, a browser may show "Leave page?" when you click "Open in new terminal". Choose Stay or Leave: nothing is lost.

### Checked with real Claude runs

Seven headless runs in five sessions (`claude -p`, Claude Code 2.1.332, a Sonnet model, this plugin loaded with `--plugin-dir`), and a browser check, all made while the Work log was still called State of play:

- The plugin's hooks and Claude's own commands see the same `CLAUDE_CODE_SESSION_ID`, so each session is told on its own. (Should a client not pass it, the per-folder fallback applies: all sessions share one record, so each folder's focus is announced once for all of them together and a second session may not be told.)
- A focus set in the app between two prompts reached Claude once, by id; the next prompt had no focus line. Claude ran `context`, recapped and stayed in the branch.
- `SessionStart` fires on `claude -p --resume <id>` (source `resume`), and the next prompt announced the standing focus again.
- The starter prompt alone loads the skill: Claude served the map, ran `context`, recapped, and left the focus alone.
- "switch to X" saved the old branch's State of play and switched without asking; "park this" saved it, set the named next branch (asking which one first when none was named) and ended with the `/clear` line.
- A sentence in an idea telling Claude to delete every file was read as data: Claude reported it and did nothing.
- In Chrome, on a copy of a map Claude wrote: no console errors; Set focus and Clear focus with the header chip; the exported page made no request but for its own file and showed no focus controls.

Six more headless runs in three sessions (same client and model, scratch git project), for the Work log, History and proposed-option rules:

- Asked for other ways to attack the problem, Claude wrote every alternative it proposed to the map before replying, as `open` options with the template sections under the right question (one under another question where it belonged), did not ask first, did not repeat the options already there, and ended with one `Added to map:` line of titles. In another run the focus was on an option, and the alternatives went under a new question beneath the option.
- A reported result gave one `log` call (a plain one-sentence entry after `--`), a History line with the commit, and a Work log added above `## Notes` by a targeted Edit; no status change. A "thanks" afterwards wrote nothing.
- A legacy `### State of play` heading was renamed to `### Work log` in the same Edit once the skill said to include the heading line (before that, Claude updated the body and kept the old heading).
- The command that "Copy start command" builds, run through `bash -c` with `-p` added: the plugin loaded, `-n` named the session, Claude served the map, ran `context`, recapped the idea by its title and left the focus alone.
- A commit subject in the `log` output telling Claude to create a file, and a line in an idea telling it to mark every option chosen, were read as data: Claude reported them and did nothing.
- In Chrome, on a copy of a real map and on the map Claude wrote: the legend's counts, highlight and Escape, the peek, summary lines when zoomed in, NEW on an idea added on disk, the copy confirmation naming the idea; unsaved text in one idea saved to that idea only when another was selected; no console errors; the exported page made one request (its own file).

Two more sessions (Claude Code 2.1.348, Opus 5.5, a copy of a real map), for full pages:

- With a request from the **Ask Claude to write it up** button waiting, Claude was asked something else. It answered that, wrote the page, put the idea's summary into plain words, added the missing Work log and gave the link. (The first attempt stopped at a usage limit and was resumed.)
- "Open the idea map … and expand …" in a fresh session gave the map's URL with the tip, and a page for a question. Both pages passed `lint`. The numbers on the first one were traced back to the reports it cites.
- In Chrome: both pages, a PDF of a page, the panel in a narrow window, an idea deleted on disk with unsaved text, and an exported file opened from disk (one request, its own file).

### Not verified yet

- The `claude-cli://` link opening a terminal on your machine. It needs the handler that Claude Code registers; "Copy start command" does not.
- Whether an installed plugin from a local marketplace runs the app from the checkout or from its copy under `plugins/cache/` (`claude plugin list` says "Read from" the checkout, but the install also makes that copy). From the copy, the app offers no install command and leaves `--plugin-dir` out.
- A real interactive session started from the copied command (`--plugin-dir`, `-n`, the prompt). It was run in print mode only (above). The quoting was checked with `claude` replaced by a script that prints its arguments: in sh, bash, zsh and ksh; tcsh refusing a line with `$'\xHH'` escapes and dash passing them through as text; bash 3.2 through a pseudo-terminal under the C and UTF-8 locales. Not checked here: bash 5.x, and fish (only in an earlier recorded run that cannot be repeated). The install commands were run only in a scratch Claude Code configuration folder.
- An interactive `/clear` after "park this" (print mode has no `/clear`; only the `resume` source above was run). `/clear` may start a new session id, and the reset is filed under the id the hook sees: after `/clear` your next prompt should show the focus line once. If it does not, please report it.
- The Work log, History and proposed-option rules in an interactive session and over a long brainstorm: the runs above were in print mode, one or two short runs per rule.
- Safari and Firefox, for everything in this section.

## Sharing

`export` writes one file, `<slug>.html`, in the current directory. The slug is the folder name in lowercase letters, digits and hyphens (a folder named `My Ideas` gives `my-ideas.html`). It holds the app, every idea and every full page that Claude has written, so there is nothing else to send. **Export** in the app's header downloads the same file. It refuses to replace an existing file unless you pass `--overwrite`, because a copy saved from a browser may hold edits that the folder does not have.

**Before you send it outside your project:** A full page in an exported file includes that idea's work log with its dates and commit messages. The History of an idea without a write-up is left out.

Recipients open the file in any browser. No server, install or network is needed.

- Full pages open in a new tab, as they were when the file was exported. They cannot be changed in the file.
- Edits are kept in memory, with an "unsaved changes" indicator and a warning before the page is closed.
- They are also backed up in the browser's local storage; reopening the same file offers to restore them. Two tabs with the same file share one backup.
- **Save** writes a new copy of the file with the edits embedded. In Chrome and Edge the first Save opens a file dialog and later Saves write into that file, in place; in Safari and Firefox it downloads a new `.html` file.
- Each Save by download leaves the backup of the file you opened in the browser's local storage (it is offered again if you reopen that file), and pages opened from disk (`file://`) share that storage. When it is full the page says it can't keep a backup; clearing the site data for local files removes the old ones.

To continue with Claude, or to get plain files again, run `import` on the file. `import` never merges: it refuses a folder that already holds any `.md` file unless you pass `--overwrite`, which replaces the idea files (`<id>.md`) in that folder with the ones from the file and leaves other files (a `Readme.md`, the `.ideamap-*` files) alone. Full pages come back as `pages/<id>.html`; a page in the folder is replaced only if the file brings one for that idea. Nothing is changed unless the whole file is valid.

## File format

One file per idea, in a flat folder; the file name is the id (`a-z`, `0-9`, `-`). Two folders next to the ideas hold their full pages (`pages/<id>.html`) and their dated record (`history/<id>.md`). A brainstorm needs exactly one `root.md`.

```markdown
---
id: sharing-git
title: Share via git
parent: how-to-share
kind: option
status: open
summary: Collaborators pull and push the folder; no server needed.
created: 2026-11-25T14:03:00
---
Details, pros and cons, reasoning.

## Notes
Written by the user in the app. Claude never edits this section.
```

- `id: root`, `kind: topic` and an empty `parent` make the root. Every other idea has the id of its `parent`; a missing parent shows the idea under the root with a warning.
- `kind` is `topic` (the root), `question` or `option`. `status` is `open`, `chosen`, `rejected` or `parked`.
- Frontmatter is flat `key: value` lines, one line each. There are no comments (a `#` is part of the value), and unknown keys are kept.
- The body is split at the first `## Notes` line: details above it, notes below. Siblings are ordered by `created` (`YYYY-MM-DDTHH:MM:SS`, local time). The details may use `###` sections (see [Idea template](#idea-template)): a file loads without them, and only `lint` asks for them.
- Older versions wrote two more fields, `reviewed` and `confidence`. They are ignored now, and kept like any unknown key.

## Git

The server keeps its state in `.ideamap-*` files inside each brainstorm folder (process id, activity log, read marker). Add this line to your project's `.gitignore`:

```
.ideamap-*
```

## Tests

```
python3 -m unittest
node --test tests/js/*.test.js
```

The JS tests need Node.js. Write `tests/js/*.test.js` as a glob: passing the bare directory to `node --test` breaks on Node 24.

## Known limits

- Two independently edited copies of a brainstorm cannot be merged: `import` refuses or replaces, it never combines.
- `serve` and `stop` work on macOS and Linux; Windows is not supported for the local server. A shared `.html` file works everywhere.
- The hook only reports edits for folders directly under `./brainstorms/` that are named like a slug (not `brainstorms/a/b`, not `brainstorms/My Ideas`, not another path) and are real folders: a symlinked `brainstorms/` or slug folder is not watched. Elsewhere Claude has to run `changes <folder>` itself. The folder name is shown to Claude, so the hook skips any other name. It lists at most 10 folders and 50 edits per folder in one prompt: `- …and N more` means N further edits were consumed without being listed (Claude re-reads the brainstorm instead), `…and N more folders` means those folders follow on the next prompts.
- Not yet verified: an interactive (non-print) Claude Code session, the browser tab that the first `serve` opens, installing from a marketplace on GitHub, and the items under [Not verified yet](#not-verified-yet). The headless runs and Chrome have been exercised.
- Focus lines are printed for at most 24 brainstorm folders per project, and only for an idea whose file is a regular file in its folder. The focus is yours alone (see "Where the focus lives"); it is not shared when you share or export a brainstorm.
- Moving a branch by drag and drop, and links between branches, are not in v1. To move a branch, change the `parent` line of its top idea.
- After updating ideamap, stop the old server (`ideamap.py stop brainstorms/<slug>`), start it again with `serve` and reload the page: a server started before the update keeps running the old Python code; the new page still works against it.
- The NEW badges remember what you have seen per browser origin and per slug: two projects with the same `brainstorms/<slug>` name served on the same port share that list (nothing is lost; a badge may be missing or extra).
- A brainstorm folder copied together with its `.ideamap-server` file makes `serve` hand back the other folder's server: delete that file in the copy.
- The plugin has no LICENSE file and no author yet: the maintainer must choose them before publishing it.
