# Tickets

**Entry:** Agreed work needs an existing ticket pulled, a missing ticket under `--track`, or an approved follow-up linked.

1. Identify the tracker by canonical URL, user choice or repository convention. A bare key can be Linear or Jira; ask only if unresolved. Use the tracker skill or CLI. Pull only agreed items and outside blockers, never the backlog or a planning parent. Never push Beads or add ticket close-out comments.
2. Reuse supplied or existing tickets unchanged. Under `--track`, write missing tickets in native markup, one per outcome with ordered checkpoints in acceptance. Keep IDs and canonical URLs. Compare the entire wave against the spec before dispatch. On failure or uncertainty stop before dispatch.
3. Import with `orch task import`; read the full ticket and blocking links from the tracker. Jira's pulled description is an index, not the source. Import outside blockers without parenting to the epic and link with native blocking edges. Keep source links instead of making planning parents into tasks.
4. Ask before adopting from a dead session; uncertain terminal state is not proof of death. Do not pull a claimed bead. For Lark or local spec resolve exact `external_ref` before creating; keep one bead per source and re-read it immediately before launch. Refresh changed definitions; use [Task endings](task-endings.md) for withdrawn work.
5. For a published follow-up reuse the deferred local bead: write its canonical `external_ref`, import it as a blocker to recover that exact ID, and preserve label, discovery links and repo/session metadata. Keep it deferred without remote parent, assignee or blocking links.
6. Retry failed pulls by URL. Reimport agreed work with `--mode`. For a held parentless blocker, record the User’s words with `orch task mode` and retry import. Clear any remaining deferral and verify the bead is open under the intended epic before dispatch.

Implementing one yourself: import with `--mode manual`, skip launch and keep the tested commit open.

**Stop:** All scoped tickets are imported or held with a precise reason. Take the imported wave to [Worker](worker.md) without splitting checkpoints into extra workers.
