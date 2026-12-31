# Conversation mode and work epics

Ownership, transfer and recovery contract for conversation-owned work.

## 1. Scope

Users should be able to finish work and put the thread away using Panda Focus Settle. A completed epic closes independently of mode. Resume restores the conversation and waits for input. Settle never certifies delivery. This change includes the orch CLI, skill, tests and matching Herdr consumers in a separate nix-config worktree. No live migration, deployment, mass closure or authority to merge. Preserve legacy records and old command behavior for legacy sessions.

## 2. Identity and mode

Key a private, atomic local record by a namespaced hash of harness and conversation ID. Use that deterministic hash with an orch prefix as the owner key for that conversation, independent of the terminal. Use the harness environment alone for identity. Codex sets `CODEX_THREAD_ID`, Claude sets `CLAUDE_CODE_SESSION_ID`, Pi sets `PI_SESSION_ID`, Agy uses `ANTIGRAVITY_CONVERSATION_ID` and Copilot uses `COPILOT_AGENT_SESSION_ID`. Reject ambiguous IDs. Herdr tracks routing, roles and terminal liveness. Its resume command never grants ownership. Workers, reviewers and councils cannot claim conversation ownership. A fork or new conversation starts off. An unbound legacy terminal must never inherit another conversation's mode.

Under the stable owner lock, revalidate the binding before mutation. Permit the same terminal or a proven gone, finished or switched previous host. Reject another live copy and uncertain liveness. No timed takeover. Use stable ownership for metadata.session, trusted authors, child orch labels, council directories, caps and locks. Resolve live addresses for hc, parenting, pane labels, fleet displays and adoption checks. Missing ownership evidence must never make work adoptable.

Use one local record for mode, max, track and binding. Mode on needs no epic. `--name` marks the pane `[o] <name>`; without it, an unmarked pane takes the open epic's title, or keeps its name when no epic is open. Each `epic start` renames the pane. Off works offline and leaves running task grants and open reviews intact. Keep mode events as display history only for new owners. Maintain the existing legacy read path. CLI mode on/off/status and epic history expose the split. Keep epic start with explicit settings compatible. Distinguish omitted mode from explicit dispatch in parsing. Omitted settings inherit conversation defaults. Explicit dispatch never inherits auto. Clear tracking or capacity with `--clear-track` or `--clear-max`. Switching to dispatch with a cap requires explicitly clearing the cap. Preserve standalone reviews and councils. Restore context on resume and compaction, including mode without an epic. Clear/new must not stop the new ID or transfer old work.

On clear or new, stop terminal-owned legacy mode before switching identities. Never stop a conversation record through this legacy path. Test both cases. Unbound legacy callers retain terminal-owned operations. A bound terminal missing its harness ID cannot switch to a second owner. Keep new ownership separate from any legacy work. Loss of the local record grants no authority. Require explicit recovery before rebinding orphaned work.

## 3. Work and history

Allow one open epic per conversation and many sequential epics. Refuse ambiguity. Use the same epic for work agreed together. Record future phases as blocked child beads before settling the last current task. Only after closure does a later request get a new epic. Otherwise the skill discloses the existing open epic and adds new work there, including when a prior task remains blocked. Link related outcomes explicitly with discovered-from, independently of conversation membership and the existing handoff --from. One handoff covers one epic. Keep completed history addressable without reopening it.

Start an epic lazily before intake. Serialize intake and closure, recheck the chosen epic, and return an explicit retryable refusal on a stale selection before writing. The skill starts a fresh epic and retries only after establishing no write occurred. Never redirect an explicitly targeted operation or automatically retry uncertain writes.

Check closure after settlement, reap and review teardown under lock. Require closed children including deferred children, batch targets and all pinned reviews. Parentless deferred follow-ups do not block. Failed, blocked and uncertain results stay open. Abandonment remains a separate explicit user decision outside this change. Persist a cleanup hold before closing a task and clear only after successful required cleanup and settlement evidence. Keep deliberately retained artifacts. Resolve handoffs before closing the epic. Make retries idempotent. Preserve mode, active context and historical review rounds. Keep manual Beads override visibly separate.

## 4. Takeover

A conversation may take over an epic with explicit user approval once every agent on it is stopped. Require one open conversation-owned work epic. Its unfinished tasks are either unclaimed or paused: claimed by a worker that has no terminal left. A paused task keeps its claim, checkout, branch and saved session, so the destination can resume or restart that worker. The destination must have mode enabled and no open epic. Stop on a busy supervisor, open question, attached agent in any state, open review, missing completion evidence, pending cleanup or uncertain state. An idle or finished worker terminal still blocks; close it with `orch agent close`.

Preview with `orch epic takeover <epic>`. Show both parties, tasks, paused workers and their checkouts, permissions and destination settings. Only after the user approves this preview may the destination submit its digest with `--approve`. The digest detects stale previews. It cannot prove consent. Recheck under both conversation locks in sorted order and the epic lock. Update owner and previous owners together using the exact Beads revision. Previous owners retain history access. Preserve task authority, receipts and destination settings. A changed preview requires fresh consent. Inspect uncertain writes before acting.

## 5. Delivery and verification

Ship identity, local mode, closure and harness hooks together. Update ADR, glossary, CLI guide, scenarios, evaluations, Herdr grouping and history. Preserve recovery of existing terminal-owned epics. Do not assign historical records to guessed conversations. Avoid mixed-version writes. Roll back only after draining new work or explicitly migrating ownership. Keep state and evidence intact.

Run isolated tests for each harness identity and resume, duplicate owner, switched terminal, fork, missing identity, new/clear, compaction and offline off. Verify trusted receipts, worker ownership, adoption guard, caps and reviews across replacement. Exercise two sequential epics, linked and unrelated history, racing intake, cleanup interruption and retry, handoffs and blocked closure. Test Herdr hook payloads and grouping with fixtures. Run typecheck, CLI suites and consumer checks. Document any unverified live harness behavior. Live rollout requires separate validation before activation.
