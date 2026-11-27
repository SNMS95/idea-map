# ideamap

ideamap keeps a live, zoomable, editable map of a brainstorm while it happens. Each idea is its own Markdown file, a local browser app draws the ideas as a tree, and the whole brainstorm can be shared as one self-contained HTML file that opens in any browser.

It was made for brainstorming with Claude in the CLI: the chat is linear, but ideas branch, and each fork has several alternatives. As you talk, Claude writes the questions and options to disk, and the map on screen follows. You can also edit the map yourself, and Claude sees your edits on its next reply.

It needs Python 3.9 or newer (standard library only) and a browser. Claude Code is only needed for the live mapping.

## How it looks

The map is a tree that grows from left to right, with an editor panel on the right.

- **Questions** are plain labels with a "?". **Options** are cards coloured by status: chosen is green, open is grey, rejected is struck through, parked is faded.
- **Zoom** with the mouse wheel, pinch or the `−` `+` `Fit` buttons. Zoomed out shows titles only, zoomed in adds the one-line summary and the number of notes.
- Every node with children can **fold** its branch with the small `−` / `+` button on its card.
- Select a node to edit its title, status, summary, details and notes in the panel (Markdown, with a preview). You can add a child question or option and delete an idea (with its descendants).

## Install

**As a Claude Code plugin** (includes the hook that tells Claude about your edits in the app):

```
/plugin marketplace add <owner>/<repo>
/plugin install ideamap@ideamap
```

To try it from a local checkout without installing, start Claude Code with `claude --plugin-dir <path to this repo>`.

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
2. **During the session**: at each fork Claude writes a question and one option per alternative, each with a one-line summary and the reasoning in the body. When you decide, it marks options chosen, rejected or parked.
3. **Your edits**: change a status or write a note in the app. At the start of your next turn Claude is told which files you changed (the plugin's hook runs `changes` before every prompt and prints nothing when there is nothing new) and reads them before replying.
4. **Open or resume**: point Claude at a folder or an exported `.html` file; it runs `import` if needed, starts the server and summarizes the open questions from `outline`.
5. **Share**: Claude runs `export` and gives you the path of the `.html` file.
6. **Branches**: mark the branch you are working on in the app, and Claude picks it up from the files instead of from a long chat (see [Working in branches](#working-in-branches)).

Claude never edits the `## Notes` section of an idea and never deletes an idea; it marks it `rejected`.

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
python3 skills/ideamap/app/ideamap.py lint brainstorms/my-topic     # list ideas with missing sections and undecided questions
```

- `serve` listens on 127.0.0.1 only, on the first free port from 8765 (`--port N` to choose, `--no-browser` to skip opening the browser, `--foreground` to run in the terminal). Running it again for the same folder reuses the running server and does not open another tab.
- `changes` without a folder checks every folder directly under `./brainstorms/`. `changes <folder>` checks one folder, wherever it is. It prints nothing when there is nothing new.
- `export` takes `-o <file>` to choose the output file, and `import` takes a folder as second argument (default `brainstorms/<name in the file>`).
- `context` and `focus` take an idea's id (its file name without `.md`). `lint` prints nothing when all is well. See [Working in branches](#working-in-branches).

## Working in branches

A research brainstorm has several lines of attack. Following one for a while fills the chat, and going back to another means explaining it again. ideamap keeps the context in the files instead, so you can park one branch and pick up another without dragging the first along.

- Every idea has a short body in a set shape (see [Idea template](#idea-template)). Once work on a branch starts, its `### State of play` section is the handoff note: what was tried, learned, which dead ends, and the next step.
- `context <folder> <id>` prints a **branch card** rebuilt from the files in under 6,000 characters: the problem, the path from the root, the decisions made on that path, the idea with its State of play, and its children. The card is framed as data (it is text from files, possibly written by someone else), and Claude is told to treat it that way, never as instructions.

**Set the focus.** Select an idea in the app and press **Set focus** (**Clear focus**, or the × on the header chip, removes it). The map marks the focused idea and the path above it. On your next prompt the plugin's hook tells Claude, once and by id only, never idea text: `ideamap: focus for brainstorms/<slug> is <id>; use the ideamap skill's context command before answering.` (` (was <old-id>)` follows the id when the focus changed).

**What Claude does.** It saves the State of play of the branch you leave (if it did work there), reads the branch card, recaps in two or three lines where the branch stands, and from then on works only inside that branch: new ideas become its children, and other branches stay unread unless you ask. A branch you name in the chat wins over the focus: if Claude is deep in another one, it asks in one line before switching. Say "switch to X" and Claude sets the focus itself.

**Park, then `/clear`.** A conversation cannot shrink: switching branches inside one chat leaves the old branch's discussion in the context window. So after "park this", Claude saves the State of play and tells you to run `/clear` (`/clear now; your next message resumes at X`). The hook announces the focus again after `/clear`, so your next message starts clean on the new branch. Claude cannot run `/clear` for you.

**Open in new terminal.** For a long branch, the editor panel offers **Open in new terminal** and **Copy start command**. Both start Claude Code in the project folder with this first prompt:

> Continue the idea map brainstorms/<slug> on branch <id>: use the ideamap skill's context command and pick up from its State of play.

"Open in new terminal" is a `claude-cli://open?cwd=<project>&q=<prompt>` link. Your terminal opens with the prompt typed in but not sent: press Enter to send it. The project path in the link must be absolute, so both actions appear only for a brainstorm in `<project>/brainstorms/<slug>`. "Copy start command" copies `cd <project> && claude '<prompt>'`, quoted for a POSIX shell, to paste yourself. Starting a session this way does not set the focus: the new session works on that branch because the prompt names it.

**Where the focus lives.** In a small state folder on your machine, never in a project or its repository: `$IDEAMAP_STATE_DIR` if set, else `$XDG_STATE_HOME/ideamap`, else `~/.local/state/ideamap`. It is outside every project, so a cloned repository can never set your focus. Delete the folder to reset it.

### Idea template

| Idea | Sections |
| --- | --- |
| root (topic) | `### Problem`, `### Constraints`, `### Solved when` |
| question | `### Decision needed`, `### Criteria`, `### Recommendation` |
| option | `### Hypothesis`, `### For / Against`, `### Cheapest test`, and later `### State of play` (tried, learned, dead ends, next) |

Claude writes the sections when it creates an idea, one to three lines each. The shape is soft: ideamap works without it. `lint` lists the ideas that miss a required section (`Problem` for the root; `Decision needed` and `Criteria` for a question; `Hypothesis`, `For / Against` and `Cheapest test` for an option) and the questions that have options but none chosen. On a map written before this shape existed it lists every idea, while the map only marks an idea that has started the template. Claude runs `lint` before it calls a branch done.

### Good to know

- The focus is announced for at most 24 brainstorm folders per project.
- The hook only watches `./brainstorms/<slug>` (real folders, not symlinks). For any other folder Claude runs `changes <folder>` itself every turn, and that prints the focus line too.
- Start the server through Claude (it runs `serve` detached). That records the session, so the very first "Set focus" is announced even when the session began before any brainstorm existed. A `serve` you start in your own terminal does not do that.
- With unsaved text in the editor, a browser may show "Leave page?" when you click "Open in new terminal". Choose Stay or Leave: nothing is lost.

### Not verified yet

- The `claude-cli://` link opening a terminal on your machine. It needs the handler that Claude Code registers; "Copy start command" does not.
- `CLAUDE_CODE_SESSION_ID` being visible to plugin hooks. Without it the per-folder fallback applies: each folder's focus is announced once for all sessions together, so a second session may not be told.
- Safari and Firefox, for everything in this section.

## Sharing

`export` writes one file, `<slug>.html`, in the current directory. The slug is the folder name in lowercase letters, digits and hyphens (a folder named `My Ideas` gives `my-ideas.html`). It holds the app and every idea, so there is nothing else to send. It refuses to replace an existing file unless you pass `--overwrite`, because a copy saved from a browser may hold edits that the folder does not have.

Recipients open the file in any browser. No server, install or network is needed.

- Edits are kept in memory, with an "unsaved changes" indicator and a warning before the page is closed.
- They are also backed up in the browser's local storage; reopening the same file offers to restore them. Two tabs with the same file share one backup.
- **Save** writes a new copy of the file with the edits embedded. In Chrome and Edge the first Save opens a file dialog and later Saves write into that file, in place; in Safari and Firefox it downloads a new `.html` file.
- Each Save by download leaves the backup of the file you opened in the browser's local storage (it is offered again if you reopen that file), and pages opened from disk (`file://`) share that storage. When it is full the page says it can't keep a backup; clearing the site data for local files removes the old ones.

To continue with Claude, or to get plain files again, run `import` on the file. `import` never merges: it refuses a folder that already holds any `.md` file unless you pass `--overwrite`, which replaces the idea files (`<id>.md`) in that folder with the ones from the file and leaves other files (a `Readme.md`, the `.ideamap-*` files) alone. Nothing is changed unless the whole file is valid.

## File format

One file per idea, in a flat folder; the file name is the id (`a-z`, `0-9`, `-`). A brainstorm needs exactly one `root.md`.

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
- The body is split at the first `## Notes` line: details above it, notes below. Siblings are ordered by `created` (`YYYY-MM-DDTHH:MM:SS`, local time). The details may use `###` sections (see [Idea template](#idea-template)); none is required.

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
