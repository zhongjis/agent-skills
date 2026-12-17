---
name: babysit-pr
description: Monitor a pull request through review and CI. Use when the user asks to monitor, watch, or babysit a PR.
adaptedFrom:
  - "https://github.com/t3dotgg/tstack/tree/11e37a74d0a6868c121cd0910ab2b3bd9873b92a/skills/babysit-pr"
---

# Babysit PR

Many repos have AI review bots. They're helpful, even if they are not always
right.

## Waiting

Use one watcher per PR: `watch_pull_request` in T3 Code; elsewhere use the
terminal route below. Every watcher on a GitHub account shares one rate limit.
Use a canonical `https://github.com/owner/name/pull/42` PR URL with lowercase
`owner/name` so terminal watchers share their lock and cache. Use the existing watcher, not
an ad-hoc polling loop.

### In T3 Code: `watch_pull_request`

Handle the existing checks and comments first. Then call
`watch_pull_request` and end your turn. T3 Code wakes you with a message when
a check fails, the required checks pass, someone comments or reviews, or the
branch conflicts.

- **Only the thread that owns the PR watches it.** If you are a delegated
  child task (a reviewer, a Sol round, any `delegate_task` child), never call
  `watch_pull_request`. The parent owns the PR. Do not watch PRs you are not
  working on.
- **A wake is news, not a merge decision.** Check the merge gate yourself.
- **Unwatch when you hand off.** A watched thread stays in Working and out of
  the user's inbox. When you stop (ready, blocked, or asking the user a question),
  call `unwatch_pull_request` first. A merge or close ends the watch on its
  own.
- **"Stopped watching, could not read it"** usually means GitHub's rate limit
  is used up. Run `gh api rate_limit --jq .resources.graphql` before you
  watch again. If `remaining` is near 0, wait for `reset` with one background
  command, then watch again. Never watch again in a tight loop.

### Everywhere else: terminal watcher

Set `pr_url` to the canonical URL and `babysit_pr_dir` to the absolute path
of this skill's directory. Set `until` to `checks` or `next-event` to override
`ready`. Only `orch` supports `merged`. Probe the `--until` flag, not the exit
status of help.

```bash pr-watch
if orch gh watch pr --help 2>/dev/null | grep -q -- '--until'; then
  orch gh watch pr "$pr_url" --until "${until:-ready}"
else
  case "${until:-ready}" in
    checks) fallback=green ;;
    next-event) fallback=any-change ;;
    ready) fallback=ready ;;
    *) exit 2 ;;
  esac
  "$babysit_pr_dir/scripts/pr-wait" "$pr_url" --until "$fallback"
fi
```

Both watchers stop on merge. For post-merge Actions use
`orch gh watch commit <merge-sha> --repo <owner/name>` when available.
Investigate failures under project instructions. Never push a repair to a merged PR.

- `ready` (default) waits for all checks, automated review on the current head and resolved threads.
- `checks` waits for required CI, or all CI when no checks are required. Use it when the repo has no review bot.
- `next-event` exits on the next unreported event.
- `merged` waits through failing checks until merge or closure (`orch` only).

In Claude Code, run it with the Monitor tool (`timeout_ms: 3600000`), so each
line wakes you. Without a monitor, run it as one long command. It ends on its
own.

Start it again after you push, after you handle an exit 1, and after a resume.
It remembers what it already reported, so nothing that arrived in between is
lost. If it says another pid already watches the PR, do not start a second one.
Kill the old one only if its events do not reach you.

With either watcher: when an event needs no action, end your turn without a
message. Never post or say "still waiting".

## GitHub rate limits

`gh pr create`, `gh pr view`, and `gh pr checks` use GraphQL. When GraphQL is
used up, the REST limit is separate and usually still has room. Use
`gh api repos/<owner>/<repo>/pulls/<n>` to read a PR, and
`gh api repos/<owner>/<repo>/commits/<sha>/check-runs` for checks.

## Reviews

Only act on checks and comments newer than the latest push. Verify every bot
finding against the source before changing code. Fix real findings and CI
failures, distinguish repository failures from infrastructure flakes, and reply
with a written reason when dismissing false positives.

Codex reviews a head only when the PR opens, leaves draft, or someone comments
`@codex review`. A push does not trigger it, so `ready` keeps waiting for Codex
on the new head. After you push a repair, comment `@codex review` once.

CodeRabbit reviews each push on its own. When it says it is rate limited, it
will not review that head: wait for CI alone and report its review as missing.
Use `--until checks` on the terminal route; in T3 Code stay on the native watcher.

Give bots 15 minutes per head. Use the chosen watcher's `ready` route with a
15-minute harness timeout for a terminal watcher (or prefix its command with
`timeout 15m`). Three minutes in, run
`scripts/bot-active.sh <pr> --repo <owner/name> --since <wait start>`
from this skill's directory. Exit 1 means no bot showed any activity (comment,
reaction, review, or check run) on the PR since then. On that exit or on the
timeout (exit 124 for `timeout`), wait for CI alone as above and report the
missing reviews. End the previous watch before switching terminal modes. A
timeout is not an approval.

Read a failing check's log before you rerun it. Rerun only an infrastructure
failure, such as a download or registry 5xx, a port already in use, or a runner
or container startup failure. A test that fails the same way twice is real: fix
it. When a test in code the diff does not change fails at random or exceeds its
time budget, apply the failing-test rule in the base branch's `AGENTS.md`.
Diagnose it only when it covers code the diff changes.

If a review bot leaves feedback you believe is not worth addressing, reply with
a written reason and resolve the comment. Use the `writing-clearly-and-concisely`
skill for every comment posted on the user's behalf.

Screenshots and videos help as well, when you have a way to upload them.

Keep the PR at the size the user's goal needs. Review loops tend to grow a
PR one cheap-looking fix at a time. Fix real bugs in the intended case.
Decline the rest with a written reason, and list them as follow-ups:
unneeded tests, guards for edge cases that do not matter, extra integration
or compatibility, and small performance costs. Prefer the fix that deletes or
narrows code.

## Base branch and merging

Keep an eye on changes to `main` and rebase when needed. The terminal watcher reports when
new base commits touch this PR's files, and when the PR becomes BEHIND or DIRTY.
`watch_pull_request` reports conflicts only, so check for BEHIND yourself
before you call the PR ready.
If an overlapping PR makes this one obsolete, stop monitoring, report it to the
user, and ask before closing the PR unless closure was explicitly authorized.

If nothing has changed, stay quiet. Check what ended the watch. Exit 0 can mean
a new event, passing CI, readiness or an actual merge. Handle `next-event` and
re-arm as needed. Report an already merged PR as merged. For an open PR, verify
readiness before reporting it ready. Merge only when the user explicitly
requested it. Right before a merge, run `git fetch` and
check the PR again. Never merge when it is BEHIND or DIRTY, or when base commits
that landed after the last green run touch this PR's files, or while a release
or deploy run is in progress or queued on the default branch; wait for it, then
check again. Rebase, push, and
wait for green again.
