# Merge

**Entry:** A reviewed and ready PR on an `auto` task. A wake, publication release or green check does not grant merge.

1. Run a fresh `orch task gate` with the exact active PR when the task has several. Compare its mode, PR, target and head to the authorization and current claims audit. Hold for a changed head, invalidated evidence, repo mismatch, unexpected third-party commits or unresolved review/decision. An uncertain read requires inspection, not an automatic retry.
2. Apply project pre-merge instructions and delivery skills. For infra, Terraform or migrations needing a plan, require current-head non-destructive plan evidence. A stale plan holds; a destructive plan is a user decision. A shared release blocker holds affected merges only.
3. Use the gate's head and method. For a queue, submit without a method flag and watch for actual merge. Otherwise squash only if allowed; if not, ask. Never bypass protection, add admin override or use deferred auto-merge instead of these checks.

Set `pr_url` to the verified URL and `head_sha` to the checked head.

```bash merge-queue
GH_PROMPT_DISABLED=1 gh pr merge "$pr_url" --match-head-commit "$head_sha"
```

```bash merge-squash
GH_PROMPT_DISABLED=1 gh pr merge "$pr_url" --match-head-commit "$head_sha" --squash
```

**Stop:** Route actual merge to [Settle](settle.md), wait on the queue, or leave the PR open with a named hold. A successful submission is not proof of merge.
