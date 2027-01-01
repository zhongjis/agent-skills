---
name: babysit-pr
description: Observe pull request checks and reviews, or handle repairs when the user authorizes them.
adaptedFrom:
  - "https://github.com/t3dotgg/tstack/tree/11e37a74d0a6868c121cd0910ab2b3bd9873b92a/skills/babysit-pr"
---

# Babysit PR

Watch before acting. Read [Repair](references/repair.md) only when authorized to repair the PR. Watching grants no merge permission.

Use one watcher owned by the PR's thread, never a child task. Use canonical `https://github.com/owner/name/pull/42` URLs with lowercase `owner/name` so watchers share their lock and cache. Do not poll separately. Inspect current checks and comments first.

Check BEHIND before reporting ready. Stop the watch when its goal is met, when blocked, when asking, or when handing off; merge and closure end it. If a watch stops unexpectedly or becomes unreadable, check `gh api rate_limit --jq .resources.graphql`. For GraphQL exhaustion, use REST for PRs or checks and wait for reset once without retrying in a loop.

Set `pr_url` and `babysit_pr_dir` (absolute skill directory). Probe for the wait flag, not the help exit status.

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

Use `ready` for all checks, current-head automated review and resolved threads; `checks` for required CI (all CI if none required); `next-event` for new evidence; `merged` to wait through checks to merge or closure when supported. Use a background monitor if available; otherwise run one long command. Keep an existing watch that delivers events; replace one only when its events no longer reach you. Re-arm after a push, handled wake or resume. Stay quiet on wakes that need no action.

Give bots up to 15 minutes per head. A running check outweighs a quota notice. Skips, timeouts and current limits are not approvals. On `bot_timeout` (exit 3), proceed to the gate without a replacement review or User question. For CI alone, switch the terminal watch to `checks` after stopping the earlier watch. Codex requires a new request after a repair push; CodeRabbit normally reviews automatically.

Read failing check logs before advising a rerun. Rerun only infrastructure failures. Repeated test failures are real; apply the base branch's failing-test rule for intermittent or slow tests outside changed code. Diagnose only tests covering changed code. Separate findings from proven bugs and new events from merge proof.

Report the verified current head and checks, missing reviews and unresolved threads as applicable. If merged, report the merge SHA; inspect post-merge Actions at that SHA when required. Observation makes no PR changes.
