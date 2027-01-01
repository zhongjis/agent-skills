# Settle

Record all agreed later phases as blocked children before final settlement. Conversation-owned work epics close automatically after tasks, reviews and cleanup finish. Parentless follow-ups remain separate.

**Before settling:** Find deferred follow-ups sourced from task or review beads (upstream `discovered-from` edges, `follow-up` label). Ask the assigned agent to capture uncaptured gaps. Set repo and session from the epic on new gaps. Deduplicate against backlog, preserving discovery edges on the canonical bead and preferring a remotely linked one.

Keep a tested manual commit open. For “that’s all”, a push or PR limit, run `orch task settle <task> --result succeeded --unlanded --file <reason>`. Explain why releasing dependents is intended. Retain the branch; link later work from it. Never count an active PR closed without merge. Ignore replaced PRs. For local squash verify the landed receipt and settle without pushing.

1. In auto always supply release evidence or quote the User excluding release, even with `--unlanded`. Ask before an unmentioned release. Verify each active PR at the merge SHA from `phase=post_merge`. For required Actions use `--workflow <file-or-id>` and require `phase=commit` at that SHA and the latest attempt. A delayed run is pending, not absent; handle approvals within authority. Bound watches with `--timeout`; at the deadline hold as pending.
2. For Deployments-only requirements, skip the Actions watch; verify the environment and latest deployment status at that SHA. Investigate failures and hold for missing, pending, timed-out or unreadable required results. Without deployment requirements, no Actions runs need not block verified merge; it never proves live delivery.

```bash post-merge-actions
orch gh watch commit "$merge_sha" --repo "$repo" --timeout "$timeout" --json
```

3. Record project evidence for every active PR in the outcome file and run `orch task settle <task> --result succeeded --file <evidence>`. Merged settlement verifies the merges and reaps. On cleanup pending, resolve the named guard before retrying.
4. Disclose retained resources. Preserve evidence on refusal or uncertainty. Use guarded reap separately only for a retry, retained remote evidence or a real port destination; never force-close or delete around refusal.
5. Report canonical gaps with existing URLs, leaving them deferred. Publish an approved unlinked gap only on User request, then use [Tickets](tickets.md) to retain the bead and links. Never infer approval to publish from settlement. Brief release as live only with project proof. Launch newly unblocked work.

**Stop:** Outcome and any retained resources accounted for; verified results and next eligible work in the brief.
