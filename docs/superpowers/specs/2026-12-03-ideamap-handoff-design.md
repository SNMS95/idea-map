# ideamap — a Work log the next session can trust

Status: draft for the user's approval, 2026-12-03. A small change on `main` (653394b plus the Safari zoom fix).

## Why
The user starts fresh sessions on a branch from the map ("Copy start command"). The next session knows only what the idea's
Work log says: the card shows History as a count (`History: 2 entries, latest ...`), never the entries. Today the Work log is
refreshed when Claude switches or parks a branch, and after a logged result only "when the overall picture changed"; "done for
today", or a terminal closed after a reply, leaves it behind.

The user first asked to see and resume a branch's earlier sessions, then weighed it: each idea may be pursued by two or three
sessions, and options that branch further multiply them. Keeping a list of sessions does not scale; a handoff that stays the same
size does. The user chose that, enforced by a hook.

## Goals
- When a reply logged a result on an idea (`ideamap.py log`), that idea's Work log has been updated before the reply ends.
- Every stop the user names ("done for today", "stop here", "continue later") refreshes the Work log of the branch worked on.

## Non-goals
Tracking or resuming sessions (dropped by the user); History entries in the card (approach B); catching work that was never logged;
a reply the user interrupts (Esc: the Stop hook does not run) or a terminal closed mid-reply; the plain-skill install, which has
no hooks (the rules still apply there).

## Anti-goals
A hook that speaks on replies that logged nothing, asks twice for the same result, or loops; idea text in what the hook prints.

## Approaches
- A. Rules only: refresh after every logged result and at every named stop. No code; depends on Claude.
- B. A, plus the card prints the latest three History entries. Logged results reach the next session even with a stale Work log.
- C. A, plus a `Stop` hook that makes Claude refresh a Work log that is behind a logged result. **Chosen by the user.**
  With C the Work log is current at the end of each reply, so B adds little and is left out.

## Design
- **`log` records a pending handoff** for this session: the folder (its real path), the idea id, and a hash of the idea's Work log
  text at that moment (empty when it has none). It goes in the per-user state folder with `ideamap_lib/state.py`'s rules: outside
  every project, `0o700`/`0o600`, bounded, read and written through `safeio`, never raising. Keyed by the session id, as `focus`
  keys its record (`CLAUDE_CODE_SESSION_ID`). No session id or no usable state: nothing is recorded, and `log` still succeeds.
- **A `Stop` hook** in `hooks/hooks.json` (Stop takes no matcher) runs `ideamap.py handoff`. It reads the hook's JSON on stdin
  (bounded) for `session_id` and `stop_hook_active`, then looks at this session's pending entries:
  - the Work log differs from the recorded hash (refreshed), or the idea or folder is gone: the entry is dropped, silently;
  - otherwise the entry is stale. With stale entries and `stop_hook_active` false, it prints
    `{"decision": "block", "reason": "..."}` and drops those entries (asked once per result); with `stop_hook_active` true it
    drops them and lets the reply end.
  - It always exits 0. Any error lets the reply end, silently. With nothing pending it reads one small file and prints nothing.
- **The reason** holds fixed words, idea ids (slugs) and the folder path escaped as `changes` prints it, at most 5 ids then
  `and N more`. For example:
  `ideamap: a result was logged on <id> in <folder> since its Work log last changed. Refresh that Work log with a targeted Edit (a few lines: Tried, Learned, Dead ends, Next), then end your reply in one line.`
- **Skill rules** (SKILL.md stays under its 175-line cap):
  1. After `log`, refresh the idea's Work log in the same reply (this replaces "only when the overall picture changed").
  2. On any stop the user names, refresh the Work log of the branch you worked on first.
  3. On the hook's line, do the refresh (no new `log`) and end in one line.
- **README**: the plugin now has this hook too; the plain-skill install has none.

## Left to the builder
The state file's layout and caps; how the Work log text is taken and hashed (reuse `card.py`'s section parsing, both headings);
whether the hook takes the session id from stdin or the environment (the README says hooks and commands see the same
`CLAUDE_CODE_SESSION_ID`; check it holds for `Stop`); exact wording; pruning of old entries (as `prune_sessions`); tests:
nothing pending, refreshed, stale, `stop_hook_active`, no session id, unusable or hostile state, deleted idea, the hook's output
byte-for-byte, the `hooks.json` and SKILL/README pins.

## Verification
The unit tests above; then a headless run in a scratch project with the plugin: Claude logs a result without touching the Work log,
the hook asks once, the Work log changes, and the next reply that logs nothing gets no hook line.
