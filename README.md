# ideamap

A live map of a brainstorm, for [Claude Code](https://claude.com/claude-code). A chat is linear, but ideas branch. While you talk, Claude writes each question and option to its own Markdown file, and a local browser app draws them as a tree that you can zoom and edit.

- **See the whole brainstorm**: what was asked, which options there are, what was chosen or rejected.
- **Read any idea in full**: a page in plain words with diagrams, every symbol explained, and its work log.
- **Work on one branch at a time**, and pick it up in a fresh chat without explaining it again.
- **Share it** as one HTML file that opens in any browser.

It needs Python 3.9 or newer (standard library only) and a browser, on macOS or Linux.

## Install

From a local checkout, once, in a terminal:

```
claude plugin marketplace add <path to this repo>
claude plugin install ideamap@ideamap
```

To try it for one session without installing: `claude --plugin-dir <path to this repo>`.

You can also copy `skills/ideamap/` to `~/.claude/skills/`. The plugin's hook, which tells Claude about your edits before each prompt, is then missing, so Claude checks for them itself.

## Use

Say it in plain words, or use `/ideamap <topic>`:

| You say | Claude does |
| --- | --- |
| "Start an idea map for naming my side project" | Creates `brainstorms/<slug>/`, opens the map and gives you its URL |
| "Open the idea map in `brainstorms/<slug>`" | Opens it and sums up what is decided and what is open. An exported `.html` file works too |
| "Expand <idea>" | Writes the full page of that idea |
| "Switch to <idea>", "park this" | Changes the branch you work on |
| "Share this map" | Exports it to one HTML file |

As you talk, Claude adds a question for each decision and an option for each alternative it proposes, and ends such a reply with `Added to map: <titles>`. It never deletes an idea and never edits your notes.

## The app

- **Map.** Colours show where an idea stands; the legend explains them and highlights a group when you click it. Zoom with the wheel, a pinch, `+` and `−`; `0` fits the map and `F` zooms to the selected idea. The **?** button explains every mark.
- **Panel.** Select an idea to edit its title, status and summary in place. **Edit text** holds the details and your notes. The `⋯` menu has the rest. Claude sees your edits on your next message.
- **Open full page** shows the idea in a new tab, ready to print. Press **Ask Claude to write it up** and Claude writes the page on your next message (later: **Ask Claude to update it**). Until then it shows the idea's own text and its work log.
- **Export** downloads the map as one HTML file.

## Work on one branch

Long brainstorms fill the chat. ideamap keeps the context in the files instead.

- **Focus** is the idea you are working on now. Press **Set focus**: on your next message, Claude loads that idea and works only inside it.
- **Work log**: a few lines in the idea's file on what was tried, what was learned and what is next. Claude keeps it current.
- **History**: a dated line for each result, with the git commit, in `history/<id>.md`.

To change branches with a clean context, say "park this", then run `/clear`. Your next message resumes at the new focus. Or use **Open in new terminal** in the `⋯` menu: it opens Claude Code with the first prompt typed in. **Copy start command** does the same for a terminal of your choice (bash, zsh or ksh if the title or the path has unusual characters).

## Share

The exported file holds the app, all ideas and the full pages Claude has written. Readers need no install. Their edits stay in the page until they press **Save**, which writes a new copy of the file. To go on with Claude, ask it to open the file.

**Before you send it outside your project:** a full page includes that idea's work log with its dates and commit messages. Without a full page, an idea's History is left out.

`import` does not merge: it refuses a folder that already holds ideas, or replaces them with `--overwrite`.

## Command line

Claude runs these for you, but they work without it. Try `serve examples/visual-id`.

```
python3 skills/ideamap/app/ideamap.py serve <folder>             # start the app and open the browser
python3 skills/ideamap/app/ideamap.py stop <folder>              # stop it
python3 skills/ideamap/app/ideamap.py outline <folder>           # print the tree
python3 skills/ideamap/app/ideamap.py context <folder> <id>      # print what to know to work on one idea
python3 skills/ideamap/app/ideamap.py focus <folder> <id>        # set the focus (--clear removes it)
python3 skills/ideamap/app/ideamap.py log <folder> <id> -- "..." # add an entry to the History
python3 skills/ideamap/app/ideamap.py lint <folder>              # list missing sections and open decisions
python3 skills/ideamap/app/ideamap.py changes <folder>           # list edits made in the app since the last call
python3 skills/ideamap/app/ideamap.py export <folder>            # write <slug>.html (-o chooses the file)
python3 skills/ideamap/app/ideamap.py import <file.html>         # turn it back into a folder
```

## Files

```
brainstorms/<slug>/
  root.md            the topic
  <id>.md            one idea
  pages/<id>.html    its full page
  history/<id>.md    its dated record
  .ideamap-*         state of the local server: add this pattern to your .gitignore
```

An idea is a few `key: value` lines and Markdown:

```markdown
---
id: sharing-git
title: Share via git
parent: how-to-share
kind: option
status: open
summary: Everyone pulls and pushes one shared folder, so no server is needed.
created: 2026-11-25T14:03:00
---
### Hypothesis
...

## Notes
Yours. Claude reads this but never edits it.
```

`kind` is `topic` (only `root`), `question` or `option`; `status` is `open`, `chosen`, `rejected` or `parked`. The `###` sections are a convention that `lint` checks; any text loads.

## Privacy and safety

- The server listens on 127.0.0.1 only. The app sends nothing anywhere and loads nothing from the web.
- A brainstorm may come from a repository you cloned. So the hook shows Claude only ids and file names, never idea text. It follows no symlinks. Full pages are cut down to a fixed list of tags and cannot run scripts.
- The focus is kept outside your projects: in `$IDEAMAP_STATE_DIR` if set, else `$XDG_STATE_HOME/ideamap`, else `~/.local/state/ideamap`. Delete the folder to reset it.

## Limits

- The hook watches only real folders directly under `./brainstorms/`, named with a-z, 0-9 and hyphens (at most 64 characters), and announces the focus for at most 24 of them. Elsewhere, Claude checks for edits itself.
- Two edited copies of a map cannot be merged, and a branch cannot be dragged to a new place: change the `parent` line instead.
- After an update, run `stop` and `serve` again and reload the page.
- If you copy a brainstorm folder, delete `.ideamap-server` in the copy; otherwise `serve` opens the original.
- Tested in Chrome and with headless Claude Code sessions. Not tried yet: full pages in Safari and Firefox, and the link behind **Open in new terminal**.

## Development

```
python3 -m unittest
node --test tests/js/*.test.js
```

The app is in `skills/ideamap/app/`: a Python server (`ideamap_lib/`) and plain JavaScript with a vendored D3. `SKILL.md` and `page-guide.md` tell Claude what to do. The design notes are in `docs/superpowers/specs/`.

## License

[MIT](LICENSE). The bundled D3 has its own [license](skills/ideamap/app/vendor/LICENSE-d3.txt).
