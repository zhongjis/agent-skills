# Settle

Record all agreed later phases as blocked children before final settlement. Conversation-owned work epics close automatically after tasks, reviews and cleanup finish. Parentless follow-ups remain separate.

**Entry:** Verify local outcomes, merged or closed PRs and failed delivery. Use this even for a result reported later by the user. Hold unmerged closures for repair or record failure. Do not close dropped work as success; ask how to handle its dependents.

For `None`, check the evidence, run `orch task settle <task> --result succeeded --file <evidence>` and retain the branch. For `landed`, run `orch task settle <task> --result succeeded`. It verifies the exact nonempty squash tree, sole parent `T`, first-parent membership on the recorded target and worker tip `H`, then reaps locally. Hold on failed proof. Only PRs need release checks.

1. In auto, perform required in-scope release steps under project gates. In watch, wait for user-operated steps. Verify each active PR's delivery requirements at the merge SHA from `phase=post_merge`, independent of who merged. For required Actions use `--workflow <file-or-id>` and require `phase=commit` at that SHA and the latest attempt. A delayed required run is pending, not absent delivery; handle pending approvals within delegated authority. Bound the watch with `--timeout`; at the deadline hold as pending.
2. For Deployments-only requirements, skip the Actions watch; verify the environment and latest deployment status at that SHA. Investigate failures and hold for missing, pending, timed-out or unreadable required results. Without deployment requirements, no Actions runs need not block verified merge; it never proves live delivery.

```bash post-merge-actions
orch gh watch commit "$merge_sha" --repo "$repo" --timeout "$timeout" --json
```

3. Record applicable project evidence for every active PR in the outcome file and run `orch task settle`. Successful PR settlement verifies merges and fully reaps. On cleanup pending, inspect and resolve the named guard, then retry settlement.
4. Disclose retained resources. Preserve evidence on refusal or uncertainty. Use guarded reap separately only for a retry, retained remote evidence or a real port destination; never force-close or delete around refusal.
5. Find deferred follow-ups sourced from task or review beads (upstream `discovered-from` edges, `follow-up` label). Ask the assigned agent to capture uncaptured gaps. Set repo and session from the epic on new gaps. Deduplicate against backlog, preserving discovery edges on the canonical bead and preferring a remotely linked one.
6. Report canonical gaps with existing URLs, leaving them deferred. Publish an approved unlinked gap only on user request, then use [Tickets](tickets.md) to retain the bead and links. Never infer approval to publish from settlement. Brief release as live only with project proof. Launch newly released dependencies after success.

**Stop:** Outcome and any retained resources accounted for; verified results and next eligible work in the brief.
