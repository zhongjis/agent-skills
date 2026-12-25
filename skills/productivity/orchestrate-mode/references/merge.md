# Merge

**Entry:** A reviewed, ready PR with `merged` or `released` delivery and merge authority: the supervisor in auto or explicitly delegated watch, or the assigned dispatch worker. A wake, publication release or green check does not grant merge.

1. Run a fresh `orch task gate` per active PR. Compare mode, PR, target and head to authorization and current evidence, including the supervised claims audit. Hold on changes, mismatches, unexpected third-party commits or unresolved decisions. Inspect uncertainty before retrying.
2. Apply project pre-merge instructions and delivery skills. For infra, Terraform or migrations needing a plan, verify the current-head plan. Hold stale plans, missing approvals or unresolved loss risk. A shared release blocker holds affected merges only.
3. Use the gate's head and method. For a queue, submit without a method flag and watch for actual merge. Otherwise squash only if allowed; if not, ask. Never bypass protection, add admin override or use deferred auto-merge instead of these checks.

Set `pr_url` to the verified URL and `head_sha` to the checked head.

```bash merge-queue
GH_PROMPT_DISABLED=1 gh pr merge "$pr_url" --match-head-commit "$head_sha"
```

```bash merge-squash
GH_PROMPT_DISABLED=1 gh pr merge "$pr_url" --match-head-commit "$head_sha" --squash
```

**Stop:** Route actual merge to [Settle](settle.md), wait on the queue, or leave the PR open with a named hold. A successful submission is not proof of merge.
