# Settle

Record all agreed later phases as blocked children before final settlement. Conversation-owned work epics close automatically after tasks, reviews and cleanup finish. Parentless follow-ups remain separate.

**Entry:** Verify the recorded finish line, including User-delivered results. Hold unmerged closures for repair or record failure. Do not close dropped work as success.

Verify `local`, `pushed` or `pr-open` evidence, settle with `--file <evidence>` and retain the branch. For `landed`, settlement verifies the nonempty squash tree, sole parent `T`, first-parent membership and worker tip `H`, then reaps locally. `pr-ready` and later require merge; `released` also requires `--file <release-evidence>`.

1. For `released`, perform delegated release steps or verify evidence from the User or dispatch worker. Verify each active PR at the merge SHA from `phase=post_merge`. For required Actions use `--workflow <file-or-id>` and require `phase=commit` at that SHA and the latest attempt. A delayed run is pending, not absent; handle approvals within authority. Bound watches with `--timeout`; at the deadline hold as pending.
2. For Deployments-only requirements, skip the Actions watch; verify the environment and latest deployment status at that SHA. Investigate failures and hold for missing, pending, timed-out or unreadable required results. Without deployment requirements, no Actions runs need not block verified merge; it never proves live delivery.

```bash post-merge-actions
orch gh watch commit "$merge_sha" --repo "$repo" --timeout "$timeout" --json
```

3. Record project evidence for every active PR in the outcome file and run `orch task settle <task> --result succeeded --file <evidence>`. Merged settlement verifies the merges and reaps. On cleanup pending, resolve the named guard before retrying.
4. Disclose retained resources. Preserve evidence on refusal or uncertainty. Use guarded reap separately only for a retry, retained remote evidence or a real port destination; never force-close or delete around refusal.
5. Find deferred follow-ups sourced from task or review beads (upstream `discovered-from` edges, `follow-up` label). Ask the assigned agent to capture uncaptured gaps. Set repo and session from the epic on new gaps. Deduplicate against backlog, preserving discovery edges on the canonical bead and preferring a remotely linked one.
6. Report canonical gaps with existing URLs, leaving them deferred. Publish an approved unlinked gap only on User request, then use [Tickets](tickets.md) to retain the bead and links. Never infer approval to publish from settlement. Brief release as live only with project proof. Launch newly unblocked work only for supervised delivery, never for dispatch.

**Stop:** Outcome and any retained resources accounted for; verified results and next eligible work in the brief.
