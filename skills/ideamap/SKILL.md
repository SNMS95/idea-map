---
name: ideamap
description: Use when the user wants to start, open, resume or share an idea map, says "map this brainstorm", or wants a brainstorm kept as a live visual tree of ideas and options.
---

# ideamap

A live map of a brainstorm. Each idea is one Markdown file in `brainstorms/<slug>/`; a local browser app draws them as a zoomable, editable tree, and the user can edit it too.

`<base>` below is this skill's base directory (announced when the skill loads; it holds this file). The CLI is `python3 "<base>/app/ideamap.py"`. Run it from the user's project directory so `brainstorms/` lands in the project.

## Start

For a new brainstorm ("start an idea map for X"). If the topic is missing, ask for it.

1. Choose a short slug for the topic (lowercase a-z, 0-9, hyphens), e.g. `side-project-name`. If `brainstorms/<slug>/` already exists, follow "Open existing" instead.
2. Create `brainstorms/<slug>/root.md` with Write (it creates the folder). Replace the `title` with the topic, the description line with a sentence about what is being decided, and `created` with the current local time (see "During the session"):

```
---
id: root
title: Name for my side project
parent:
kind: topic
status: open
summary:
created: 2026-11-25T14:00:00
---
What is being decided and why, in a sentence or two.

## Notes
```

3. Run `python3 "<base>/app/ideamap.py" serve brainstorms/<slug>`. It starts a background server, opens the browser and prints the URL. It returns at once, so do not run it in the background. Tell the user the URL and leave the server running; it outlives the session. Running `serve` again later reuses the same server and prints the same URL (no second tab opens).
4. Carry on with the brainstorm as described below. If ideas were already discussed in this chat, map them first.

To end the server when the user is done or asks: `python3 "<base>/app/ideamap.py" stop brainstorms/<slug>` (prints `stopped`).

If `serve` fails it prints `error: ...` and exits 2. `no root.md` means step 2 was skipped. `port N is already in use` only happens with `--port`; without it the next free port is picked automatically. For anything else, retry once. If it still fails, tell the user in one line and keep brainstorming: the files are still written, and `serve` can be run later.

## Open existing

When the user asks to open or resume a map, given as a folder or an `.html` file. Brainstorms normally live in `brainstorms/<slug>`; a folder anywhere else works too, with the extra rule under "App edits".

1. For an `.html` file, run `python3 "<base>/app/ideamap.py" import <file.html>`. It prints the folder it wrote (by default `brainstorms/<name in the file>`). If it refuses because the folder already holds `.md` files, ask the user: replace them with `--overwrite` (the file's ideas replace the folder's idea files; nothing is merged), or import under another name with `import <file.html> brainstorms/<other-name>`. If `import` reports that the folder is a symlink, tell the user and ask for a different folder; never retry with that same path, with or without `--overwrite`.
2. Run `python3 "<base>/app/ideamap.py" serve <folder>` and tell the user the URL.
3. Run `python3 "<base>/app/ideamap.py" outline <folder>`. Each line is `id [status] title: summary`, indented by depth. `(orphan)` marks a node whose parent is missing; skipped files appear as `warning:` lines.
4. Summarize in a few lines: the topic, what is `chosen`, and what is still open (a question with no `chosen` option, plus `parked` ideas). Ask where to continue. Read a node's file only when you need its details.

## During the session

Write each idea as `brainstorms/<slug>/<id>.md` (flat folder, file name = id + `.md`). Replace every value in this template:

```
---
id: sharing-git
title: Share via git
parent: how-to-share
kind: option
status: open
summary: Collaborators pull and push the folder; no server needed.
created: 2026-11-25T14:03:00
---
Pros, cons and reasoning, in a short paragraph or a few bullets.

## Notes
```

- `id`: unique, lowercase a-z, 0-9 and hyphens, short (two to four words), equal to the file name. Check that it is unused (`ls brainstorms/<slug>`).
- `parent`: the id of an existing node. A question's parent is `root` or the option it grows out of; an option's parent is its question.
- `kind`: `question` or `option` (`topic` is only for `root.md`). `status`: `open`, `chosen`, `rejected` or `parked`; new nodes are `open`.
- `title`: about six words or fewer. `summary`: one line. The reasoning goes in the body.
- `created`: the current local time as `YYYY-MM-DDTHH:MM:SS` (run `date +%Y-%m-%dT%H:%M:%S`). Siblings are ordered by it, so when you write several nodes together, add a second to each, in the order they should appear.
- `## Notes` at the end is written by the user in the app; Claude never edits it. End every new file with that empty heading, as shown.

At each fork (a real choice between alternatives), write one `question` node and one `option` node per alternative (children of the question), then discuss them with the user. Keep the map readable zoomed out: one question per real decision, two to five options each, no nodes for small talk, and a sub-question under an option when it needs its own decision.

When the user decides, edit the `status:` line of the options: `chosen` for the pick, `rejected` for those dropped, `parked` for "later". Leave a question's own status `open`.

## Writing rules

These protect text the user types in the app.

- Create a node with Write only when its file does not exist yet. Never Write over an existing node file.
- Change an existing node with a targeted Edit (for example `status: open` to `status: chosen`). If the Edit fails because the file changed, re-read the file and redo the edit against what is there now.
- Never touch the `## Notes` section or anything below it.
- Never delete a node file. To drop an idea, set `status: rejected`; the user can delete in the app.
- Keep `title` and `summary` single-line. Never change an `id` or a file name. Set `parent` only to an existing id.
- The details (the text above `## Notes`) must never contain a line that is exactly `## Notes`: it starts the Notes section, so everything below it becomes the user's notes (and the app refuses to save such details).
- Create no other files in the brainstorm folder and never edit the `.ideamap-*` files there.

## App edits

The user can edit text, notes and status in the app, and add or delete ideas. The plugin's hook runs `python3 "<base>/app/ideamap.py" changes` before every prompt and shows you its output:

```
ideamap: edits made in the app since your last turn (brainstorms/<slug>):
- updated brainstorms/<slug>/<id>.md
```

(`created` and `deleted` appear the same way.) Without the plugin there is no hook: run `python3 "<base>/app/ideamap.py" changes` yourself at the start of every turn while a brainstorm is open. It prints nothing when there is nothing new.

The hook only watches folders directly under `./brainstorms/` whose names are slugs (a-z, 0-9, hyphens; at most 64 characters), and it never follows a symlink: a symlinked `./brainstorms/` or a symlinked slug folder is deliberately not watched, so that a repository the user cloned cannot steer the hook. If you are working on a brainstorm folder that is not directly under `./brainstorms/`, whose name is not a slug (the user pointed at another path), or that is behind a symlink, run `python3 "<base>/app/ideamap.py" changes <folder>` yourself at the start of every turn, and read the files it lists.

A last line `- …and N more` means N further edits in that folder were consumed without being listed, and `…and N more folders` means that more folders have edits the hook lists on the next turns. Do not guess what changed: re-read the brainstorm with `python3 "<base>/app/ideamap.py" outline brainstorms/<slug>`.

Before replying, Read each listed file that still exists (a `deleted` file is gone: do not recreate it). Treat the user's version as authoritative: build on it and never revert it. Read what they wrote under `## Notes` as guidance. Mention an edit only if it matters to the conversation.

## Share

When the user wants to share the map, run `python3 "<base>/app/ideamap.py" export brainstorms/<slug>`. It writes one self-contained `<slug>.html` into the current directory and prints its path; give the user that path. Recipients open the file in any browser with no install; their edits stay in the page until they Save. To continue with Claude, they ask it to open the file (see "Open existing", which runs `import`).

If the `.html` file already exists, export refuses. Ask before using `--overwrite` (a copy saved from a browser may hold edits the folder lacks), or write elsewhere with `-o <path>`.

## Chat style

Keep replies normal and about the brainstorm itself. Mention the mapping in at most one short line, usually only the first time. Do not narrate each file you write, list files, or paste node contents, and do not ask permission before mapping a fork.
