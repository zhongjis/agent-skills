# Events and bead state

Owns `event.sh` validation and field encoding, bead status and closure, PR metadata, and reading worker results. The routine recording rule lives in [SKILL.md](../SKILL.md#records); the needs-user hold and `decided` answers live in [SKILL.md](../SKILL.md#blocking-questions).

## Events

`scripts/event.sh` validates the event name and first-line `event=<name> k=v…` format and writes a comment as actor `o-$HC_TERMINAL_ID`. `--body "<text>"` is accepted anywhere after the event name; the body follows the parseable first line, and k=v values hold IDs, SHAs, URLs, fixed words, and short text such as `q=`. Values may contain spaces and line breaks.

- The script rejects `merged` without `merged_sha=<40-hex sha>` (it also sets that metadata) or `pr=<PR URL>`, and `settled` without `result=succeeded|abandoned|failed|blocked|uncertain`.
- `reaped` is recorded by `reap-worker.sh --bead`; `start-worker.sh` records `dispatched` on its explicit bead through `event.sh`.
- `ready` is a PR whose gates closed (`pr-wait` exit 0, and every check on its head passed or skipped), with its head SHA.
- `blocked reason=needs-user` and `decided`: see [Blocking questions](../SKILL.md#blocking-questions).
- `send-reinstruction.sh <name> <worktree> <bead> <text>` writes the full `event=re-instructed` comment before sending a pointer; reviewer calls require a newly assigned review bead and `--last-reviewed <commit>`.
- Record every other orchestrator event yourself.

**Field encoding:** `event.sh` writes `key=value` bare unless the value (a) contains a newline, CR or tab, (b) starts with `"`, or (c) contains a space followed by `[a-z][a-z0-9_-]*=`; it then writes `key="<escaped>"`, where `\` becomes `\\`, `"` becomes `\"`, newline `\n`, CR `\r`, tab `\t`. Readers: a value that starts with `"` and has a closing unescaped `"` followed by a space or the end of the line is decoded with those escapes, and the next field starts at the next `key=` token; any other value runs to the next known ` key=` as before. Short tokens such as `result=abandoned` are never quoted. Consumers extract only known keys (including `question`, `reviewer`, `model`) rather than treating every whitespace token as a field.

## Bead status and closure

Bead status is coarse state: queued `open`, working `in_progress` claimed by the worker's full name (`w-<key>` or `w-<key>-<slug>`, also its `BEADS_ACTOR`), `blocked`, done `closed`. Before claim, an imported bead keeps its pulled status. Write current PR facts only after claim, as metadata: `pr_url`, `head_sha`, `merged_sha`, `review_round`, `blocked_reason`; a repair’s second PR replaces `pr_url`, while report comments retain the history. Write `base` metadata as `<ref>@<sha>`.

Close a task bead only after verifying its merge SHA on the target branch; non-merge work closes at `settled result=succeeded`. Close it as its claimant, `bd close <bead> --actor <assignee>`, and clean up only after the close succeeds. Work the user drops (a PR closed unmerged, a scrapped experiment) settles `result=abandoned`, never `succeeded`; before closing it, ask the user what each `blocks` dependent should do, because closure makes dependents dispatchable. A changed PR head reopens the task bead for re-review; earlier readiness does not cover the new head. Closure does not replace the prerequisite's `settled result=succeeded` release gate.

## Worker results

Read worker results from `bd comments <bead> --json`, selecting `event=report` comments from the assigned actor. Their first line is `event=report kind=<ready-local|pushed|pr-opened|blocked|done> head=<sha> [pr=<url>]`; the body holds results, checks and evidence paths. Screenshots/evidence remain files outside the worktree. The screen and watcher establish lifecycle or dialogs, not the result; verify report claims at the destination.
