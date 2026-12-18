# Observe a pull request

**Entry:** Need facts about checks, automated reviews, threads or merge on a PR.

Use one watcher owned by the PR's thread, never a child task. Use canonical `https://github.com/owner/name/pull/42` URLs with lowercase `owner/name` so watchers share their lock and cache. Do not poll separately. Inspect current checks and comments first.

In T3 Code use `watch_pull_request`, then end the turn. It reports conflicts, not BEHIND; check BEHIND yourself before reporting ready. Call `unwatch_pull_request` when ready, blocked, asking or handing off; merge and closure end the watch. A stopped/unreadable watch may mean GraphQL limits: read `gh api rate_limit --jq .resources.graphql`; wait for reset once, not in a retry loop. Read PRs or checks with REST if GraphQL is exhausted.

Elsewhere set `pr_url` and `babysit_pr_dir` (absolute skill directory). Probe for the wait flag, not the help exit status.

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

Use `ready` for all checks, current-head automated review and resolved threads; `checks` for required CI (all CI if none required); `next-event` for new evidence; `merged` to wait through checks to merge or closure when supported. In Claude Code use Monitor; otherwise run one long command. Keep an existing watch that delivers events; replace one only when its events no longer reach you. Re-arm after a push, handled wake or resume. Stay quiet on wakes that need no action.

Give bots up to 15 minutes per head. After three minutes use `scripts/bot-active.sh <pr> --repo <owner/name> --since <start>`; no activity, timeout or a bot usage limit is missing review, not approval. For CI alone, switch the terminal watch to `checks` after stopping the earlier watch. Codex requires a new request after a repair push; CodeRabbit normally reviews automatically.

Read failing check logs before advising a rerun. Rerun only infrastructure failures. Repeated test failures are real; apply the base branch's failing-test rule for intermittent or slow tests outside changed code. Diagnose only tests covering changed code. Separate findings from proven bugs and new events from merge proof.

**Stop:** Report the verified current head and checks, missing reviews and unresolved threads as applicable. If merged, report the merge SHA; inspect post-merge Actions at that SHA when required. No changes to the PR.
