# Automatic inbox, finish lines and worker-run reviews

Status: phases 1–3 implemented in the CLI. The [inbox reference](../../orch/references/inbox.md) specifies the adapter contract. Keep manual watches until each harness passes live verification.

This spec changes how results reach the lead, how far each task goes, and who handles review findings. When a phase lands, it amends [Epics, task modes and merge authority](orch-epic-modes.md), [ADR 0001](../adr/0001-orch-thin-host-wrapper.md) and [ADR 0004](../adr/0004-orchestration-responsibilities.md) where they conflict. [Conversation ownership](orch-conversation-epics.md) is unchanged.

## Terms

- **User:** the person who asked for the work.
- **Lead:** the orchestrator, the agent the User talks to.
- **Worker:** an agent the lead starts for one task.
- **Harness:** the program an agent runs in, such as Claude Code, Pi, Codex or agy.
- **Waiter:** a background process that waits for the next item for one conversation. It uses no model calls.
- **Finish line:** how far a task goes before it counts as done.

## Problems

Evidence comes from one large orchestration run on the previous version and from replays against `c6c4181`.

| Problem | Evidence |
| --- | --- |
| Results wait because the lead must remember to run `orch epic watch`, which exits on every wake. | 29 reports arrived while the lead was idle with no watch running. The longest wait was 9 hours. In replays, the current instruction restarted the watch in 0 of 3 trials. |
| An unresolved terminal error wakes the lead again after 5 seconds, so the lead learned to sleep instead of watching. | Reproduced in 3 of 3 trials. |
| `dispatch` cannot push or open a PR, even when the User asks. | `orch/src/intake.ts` and `orch/src/worker.ts` refuse it. |
| A reviewer can report on a commit other than the one under review. | Reproduced. |
| Tasks ask for broad local test runs that CI repeats. | 16 of 17 tasks named one. |
| The User is asked about unlikely race conditions. | 6 of 11 questions. |
| Every finding passes through the lead, which rewrites it for the worker. | In replays the lead rewrote findings. A model sorted about 205 past findings twice: about 85% could be decided by the worker alone, 11% needed the lead and 4% needed the User. No person checked those labels. |

## Principles

1. **`orch` stays a thin wrapper.** The lead decides with the User. `orch` records the decision, checks facts and delivers results. A mode does not limit how far a task may go, apart from the two temporary or safety limits named under "Who lands".
2. **Delivery does not depend on memory.** No agent has to remember to listen.
3. **Never type into a terminal to deliver a result.** Typing can submit the User's half-written message.
4. **Extend what exists.** Reports stay in Beads comments. Existing acknowledgements, locks and conversation bindings are reused.

## Phase 1: inbox and finish lines

### Inbox

The inbox is a view, not a new store. Every item has exactly one recipient.

| Item | Recipient |
| --- | --- |
| A worker's report | The lead that owns the task |
| A reviewer's report | The lead that requested the review. From phase 3, the worker that requested it |
| A problem `orch` raises | The lead that owns the task or review |

Resolve a lead through its existing conversation binding, or its terminal for legacy work. This includes open reviews while orchestrator mode is off. Resolve a worker through its live assignment and the reviews linked to that task. Delivery, reading, acknowledgement and status all use the same recipient check, so a worker never sees another task's items.

Takeover preserves acknowledgements by previous owners.

An item is **pending**, then **delivered**, then **acknowledged**. A private local record per recipient holds only delivery times, keyed by item ID. `orch task ack` and `orch agent send --ack` remain the lead's ways to acknowledge a report. Phase 3 lets a worker acknowledge its own review reports.

Report delivery is at least once. A delivered report is not sent again while the recipient works on it. It is sent again when the conversation resumes or compacts, or after 15 minutes if the recipient is idle and has not acknowledged it. Losing the local record can cause a repeat, never a lost report.

Each report is handled by its own ID. `orch agent result <name> --report <id>` returns that exact report after checking its author and assignment. Without `--report`, the command retains its latest-result behavior. A reviewer's report also stores a copy of the review notes as they were when it was sent, because the notes can change later. The inbox lists every unacknowledged report, oldest first.

One new command waits for items:

- `orch inbox wait` blocks until an item is pending, prints a short pointer, records the delivery and exits.
- `orch inbox wait --deliver <command>` keeps running for the whole session. It passes each pointer to the command and records the delivery only when the command succeeds.

Both waiters retry temporary Beads and terminal read failures with backoff. The detached waiter also retries failed deliveries. See the [inbox reference](../../orch/references/inbox.md#waiter-protocol) for timeouts and adapter restart rules. Known limit: one comments read per open task per poll.

The pointer names the task, the report ID and the report kind. It never contains report text, because that text is untrusted.

Only one waiter runs per recipient, enforced with a kernel lock that is released when the process ends. A waiter reads fresh state when it starts, so it finds items that arrived earlier. With `--deliver` it stays quiet while there is no mode or work, and picks up work that starts later. It exits when the harness exits or the conversation moves to another terminal.

### Harness adapters

Each adapter keeps one waiter available for the whole session and turns each pointer into a new turn. Adapters live with the existing integrations in `nix-config`. A new harness needs only an adapter.

| Harness | Adapter | Status |
| --- | --- | --- |
| Claude Code | `SessionStart` and `Stop` hooks with `asyncRewake: true` run `orch inbox wait` and exit 2 to wake the session. Each turn end starts the next wait. With no mode or work the hook exits 0 at once. | Wake from `Stop` tested, idle and mid-turn. `SessionStart` untested |
| Pi | The extension runs `orch inbox wait` in a loop and calls `pi.sendMessage` with `triggerTurn: true` and `deliverAs: "followUp"`. | Wake tested, idle and mid-turn. The loop is untested |
| Codex | The session hook starts a detached `orch inbox wait --deliver`, which calls `codex queue --thread <id> --message <pointer>`. Sessions must run with `--no-daemon`. The resume command already passes it; check new sessions too. | Wake tested, idle and mid-turn. Starting it from the hook is untested |
| agy | The session hook starts a detached `orch inbox wait --deliver`, which calls `agy agentapi send-message <conversation-id> <pointer>`. If that cannot reach an open terminal session, use a background command that wakes the agent when it finishes. | From documentation and command help only. Untested |

In the wake tests a half-written message stayed in the input box and was not submitted.

Claude Code enforces the hook's `timeout` on `asyncRewake` hooks and discards the output of an expired hook. Set a long explicit timeout, and test what happens when it expires while the session is idle. If expiry leaves the session without a waiter, end the wait shortly before the timeout with a wake that says nothing is pending. That costs one short turn per timeout.

If an adapter fails or is missing, `orch mode status` and `orch epic status` say that nothing is listening. Reports remain visible as `report_waiting`. `orch` never falls back to typing.

Switch each harness on its own. A lead stops running `orch epic watch` only on a harness whose adapter has passed the live tests. On any other harness, including agy until someone can test it, the lead keeps the watch. `orch epic context` uses the lead’s verified declaration, not a momentary listener check. It reports listener health separately: a verified adapter without a live waiter is “between waits or stopped”. Keep `orch agent watch` for manual use. The lead watches PRs only for tasks without a plan.

### What wakes the lead

In phase 1 every report still wakes the lead, because the lead still runs reviews and releases PRs. Keep the current kinds and add `question` and `failed`. `blocked` stays valid and means `question`.

### Problems `orch` raises

- **Stopped without a report:** the task is open, its agent's terminal is idle, gone or failed, and there is no report since its last instruction. Derive this from current facts, not from a change seen by a running waiter. An older report does not count. For tasks on the phase 3 protocol, progress does not count either: the agent must have sent `done`, `question` or `failed`, or be waiting on a review or PR check that `orch` has recorded. Use the same detector for `orch epic status`. Allow 90 seconds for launch or re-instruction, longer than launch confirmation. Start from the later of the instruction and terminal status change. Before the first instruction, use the claimed bead’s update time instead of the instruction time.
- **Terminal blocked or in error:** wait for the lead to be idle, recheck the agent and deliver once per continuous failure. Include the [snapshot count](../../orch/references/inbox.md#waiter-protocol). Discard pending errors on recovery.

`orch` can see background work only on Pi today. On other harnesses, treat background work as unknown: wait 15 minutes from the later of idle onset and the last instruction, then say "may have stopped".

### Finish lines

Mode says who follows the work. The finish line says how far it goes. The two are independent.

| Mode | Who follows the work | Default finish line |
| --- | --- | --- |
| `dispatch` | Nobody. The worker finishes alone. | `local` |
| `watch` | The lead | `pr-ready` |
| `auto` | The lead, who also decides, lands and releases | `released` |

The lead sets a different finish line when the User asks. Reuse the existing `--delivery` flag and metadata field.

A worker's `done` means its own part is finished. Settlement means the whole task is finished, so it closes the task and releases the tasks that depend on it. Check them separately:

| Value | `orch` accepts the worker's `done` when | The task settles when |
| --- | --- | --- |
| `local` | The reported commit is the worktree's clean `HEAD`. | The lead accepts the evidence. Keep the branch. |
| `local-squash` | Same as `local`. | The existing landing receipt verifies. |
| `pushed` | The remote branch is at the reported commit. | Same fact. Keep the branch. |
| `pr-open` | Every active PR is open at its reported commit and targets its recorded branch. | Same fact. Keep the branch. |
| `pr-ready` | Every active PR also is not a draft and has passing checks, required approvals, no unresolved threads and no conflicts at its reported commit. | Every active PR is merged, as today. A PR closed without merging does not settle as a success. |
| `merged` | Same as `pr-ready`. If the worker lands, every active PR is merged. | Every active PR is merged into its recorded target. |
| `released` | Same as `merged`. If the worker lands, the report also names release evidence. | Merged, and the lead accepts the release evidence under the project's rules. |

The worker's `done` never needs a readiness record from the lead. That record, the claims audit and the full `orch task gate` belong to landing. When the lead or the User lands, landing comes after `done`. If they were required for `done`, the worker and the lead would wait for each other.

When a `dispatch` worker lands, it first reports `orch agent report --kind pr-opened --head <sha> --pr <url> --file <evidence>`. It passes the gate while the PR is open, merges, does any release steps, then reports `done` with the PR URL and merge evidence. A `released` task also requires `--release <single-line-evidence>` on this `done` report and `--file <release-evidence>` on successful settlement. The lead accepts release evidence under project rules; `orch` does not determine whether a deployment satisfies project policy.

A failed check refuses the report and names the missing fact. An unreadable fact is uncertain, not failed, and exits 3 as today. An investigation with no commit uses `local` at its unchanged base.

Supervised tasks without a review plan retain milestone reporting. Planned tasks and `dispatch` use the `done` checks above.

A PR already merged at the reported commit into the recorded target satisfies `pr-open` and `pr-ready`. Review bot completion is a landing gate, not a `pr-ready` condition.

Existing tasks keep their meaning. Read `none` as `local`, `pr` with `watch` as `pr-ready`, and `pr` with `auto` as `released`. Do not rewrite stored records. A changed default never upgrades a recorded task. If a record lacks its mode or delivery, take them from the original definition or hold and ask. Never fill them from current defaults.

**Intake:** `orch task add` and `orch task import` accept `--independent-review` and `--no-ci` and preserve those facts alongside mode and finish line. `--repo <path>` records the source checkout for a task outside the epic's repository; its worker, gate and settlement use that checkout. It accepts any folder of the repository, requires a GitHub origin when the finish line needs a PR, and cannot change once the task has a worktree. For `--no-ci`, the gate and bot-review readiness accept a passing full run at the exact PR commit instead of absent checks: record `orch task log <task> --event ready --field pr=<url> --field target=<branch> --field head=<full-sha> --field full=pass`. This substitution is not available when any actual or required CI check exists. Review-bot checks do not count when deciding whether a repository has CI. Required checks and approvals still apply. At dispatch landing, treat a silent review bot as absent only after the observation window from `bot_window_started_at` expires for that head. Until then hold and give the retry time. Hold if the start is unknown or a review is unfinished. Only the owning lead may attest local fallback.

### Who lands

| Mode | Who merges |
| --- | --- |
| `dispatch` | The worker, only when the finish line is `merged` or `released`. |
| `watch` | The User. The lead lands only when the User set a finish line beyond `pr-ready`. |
| `auto` | The lead. |

A dispatch worker follows the same steps as [Merge](../../skills/productivity/orchestrate-mode/references/merge.md), including the exact-commit check, and never bypasses protection. It merges only after `orch task gate` passes. Today the gate runs only for the lead and accepts readiness only from the lead. Add one narrow exception: the live assigned worker of a `dispatch` task with finish line `merged` or `released` may run the gate and record readiness for that task. The gate accepts readiness only from that worker or from the lead that owns the task. Today it accepts any lead's record.

`orch` does not merge, so it cannot stop an agent from calling `gh` directly. The worker contract forbids merging in any other case. Repository protection remains the hard limit.

Limits on `dispatch`:

- **Independent review:** supply `--review-plan <path>` at intake. A bare legacy `--independent-review` has no reviewer selection; it still requires supervision.
- **`local-squash`:** always refuse it at intake and suggest `watch` or `auto`. It changes the User's own checkout, and its safety proof needs a second party to audit the work.

Ship the matching instructions in phase 1: the worker contract, publication reference, task template, and the finish line in `orch agent context`. Without them a dispatch worker stops at its first commit.

A dispatch worker's `done`, `question` or `failed` still wakes the lead. The lead tells the User, settles the task record and starts no new work.

### Reviewer reports

Refuse a reviewer's report when its commit differs from the review's pinned `review_head`. Name both commits in the error.

## Phase 2: rules

These are instruction changes to the skill, contracts and task template.

### Local checks

1. The repository's written rules come first.
2. Otherwise run focused tests while working, and one test at each affected service boundary when a change spans services.
3. Run the full set once before merge. CI does this. Without CI, the worker runs it once on the final commit after bringing in the latest target branch, and the gate reads that result.

Do not name a broad local command in a task when CI already covers it, unless the User asks.

### Unlikely edge cases

Do not build for, or ask about, an unlikely race condition or edge case. List it as a known limit in the PR. Fix it without asking if it breaks an acceptance criterion, loses data or leaves access open. Add locks, retries or fallbacks only for a real incident or behavior documented by the API in use.

### When to ask the User

Ask first only for:

- deleting data;
- downtime;
- spending money;
- messages that other people receive, including GitHub comments;
- product direction;
- new or rotated keys;
- permission changes.

An exact action the User already approved in the task needs no second approval. An agent may reply to review comments on the PR it opened for its task. Publishing the PR itself is covered by the finish line.

In `auto`, do everything else without asking, including merge, release and live verification. In `watch`, the User also makes the landing decision. This replaces the current `auto` rule that allows in-scope permission changes without asking.

Ask in a normal message and end the turn. Do not use a question panel, because it blocks incoming results. Record the question with `orch task ask`, hold only the affected work and continue the rest.

### Repository rule

The product repository's contributing guide currently allows broad local runs for changes that span services. A separate PR there replaces that with the wording the User approved: "Run broad checks locally only when User asks. For a change that spans several services, run focused tests at each affected service boundary. CI runs the affected set before merge."

## Phase 3: workers run their reviews

Phase 3 depends on phase 1, because the worker needs an inbox to receive review results.

### Flow

At add/import, `--review-plan <path>` takes a positive per-scope round limit for the time before the PR opens and independent assignments. The lead chooses each model. Optional scope fields are `harness`, `effort`, `focus` and `confirmSameModelFamily`. Existing plans with shared harness/model and string scopes remain readable.

```json
{"rounds":3,"scopes":[{"name":"main","model":"gpt"},{"name":"visual","model":"claude"}]}
```

Resolve aliases and author permissions once at intake or amendment. Store the concrete settings per scope. Request all uncovered scopes against the same frozen HEAD before repairs. Launch independent reviewers as slots allow. Keep the requesting worker yielded during dispatch. Preserve each scope's actual harness and session across rounds. Hold landing until every scope covers the final head or has used its rounds, and findings are resolved. Each planned reviewer reports a JSON array of `{id,text}` findings. Address outcomes and decisions with `orch task finding <review> --id <id> --outcome <choice> --file <reason>`.

1. The lead records the review plan with the task: reviewer harness and model, scopes, round limit and any special focus. The worker cannot change it. With no open review, the lead can replace an unusable plan, or raise its pre-push limit when the User grants a round, using `orch task amend-review <task> --review-plan <path> --file <reason>`. Preserve prior plans and findings.
2. The worker finishes a commit, requests the review and ends its turn. Record the request even between one-shot waits. After 90 seconds without launch, alert the lead. `orch` starts the reviewer from the recorded plan and builds the brief from the task definition. The worker cannot add its own argument to the brief, so the review stays independent.
   - Each scope keeps one reviewer. A later round goes to that reviewer in the same session and checkout, resuming the saved session if the reviewer was closed. It covers the changes since the last submitted review.
   - After a rewrite the round covers only the patches that `git range-diff` shows changed. A lost session does not widen the range. A plan amended to another harness or model starts a new reviewer on the full range.
   - After the worker reports `pr-opened`, each scope gets one more round, whatever the limit. It covers repairs made after push. A scope without rounds left does not block requests for the others.
   - A request waits while its reviewer is still working. A stalled or failed round changes neither the reviewer nor the last reviewed head.
3. The reviewer takes over the worker's place under the agent limit. `orch` does not count the requesting worker when it checks for a free place. Otherwise a limit of 1 would block every review. The place passes back the same way: the reviewer's report wakes the worker only after the reviewer's turn has ended and a place is free. If a reviewer cannot start, the request stays recorded and the lead gets an item.
4. The reviewer submits its findings with its report. `orch` stores them unchanged in the report comment, each with an ID that is unique in that round. The reviewer's notes can still change; the submitted findings cannot.
5. The reviewer's report goes to the worker's inbox. The worker reads the original findings.
6. The worker fixes clear bugs inside its task and records an outcome for every finding ID: `fixed`, `listed` or `sent-to-lead`, with a reason.
7. The worker sends the lead any finding that touches another task, a shared contract or the agreed scope, any conflict between findings, and any finding it wants to reject.
8. The lead decides: fix, skip or defer. `sent-to-lead` stays open until then, and a required fix stays open until the worker records it as `fixed`. The lead records the reason against the finding ID. It does not rewrite the finding or write the fix. In `watch`, the lead asks the User only for items on the ask-first list and landing decisions.
9. After the PR opens, the worker also handles CI failures, conflicts and review comments on that PR until its part is done.
10. Before landing, the lead sees every finding with its outcome and can overturn any of them. The gate holds unless every scope in the review plan has a completed review covering the landing commit, or has no rounds left, and every finding is closed. Repairs after the last round land without another review; the gate output names the last reviewed commit. An open review that never reported holds the gate. Closing it without a submission grants no coverage and spends no round. A `fixed` outcome requires a different landing commit. A finding is open while it has no outcome, waits for the lead, or has an overturned outcome.

Agents still never contact each other's terminals. Requests and results pass through `orch` records and inboxes. The lead remains accountable for the result.

`dispatch` tasks use this flow only when the task names a review. The same audit gates `done` and successful settlement at every dispatch finish line. Nobody manually audits the worker's outcomes there, so a finding for the lead becomes a `question` and holds the task.

### Report kinds

For tasks with a recorded review plan, three kinds wake the lead:

- `done`: the worker's part is finished and verified. In `auto` this is the lead's signal to audit, land and release.
- `question`: a decision is needed.
- `failed`: the worker cannot continue.

Everything else becomes progress, which is stored but wakes nobody.

For `local-squash`, landing proof currently accepts only a `ready-local` report. On this protocol it accepts the verified `done` report instead. The audit and the landing receipt name that report's ID and full commit.

Tasks without a recorded review plan keep the old protocol until they close, and all their reports still wake the lead. This protects a worker that reported `ready-local` before the upgrade and is waiting for an answer.

`orch` also watches the recorded PRs of a `pr-ready` task after `done`, because the User lands them. The task stays open during that time. The lead gets an item when all of them have merged, so it can settle the task, and when one closes without merging.

## Order

Phase 1, then 2, then 3. Phase 2 does not depend on phase 1 and can move earlier if needed. Within phase 1, build finish lines and the reviewer check first, then the inbox, then one adapter at a time. Each adapter can land alone, because `orch epic watch` keeps working on every other harness.

The `orch` change and the matching `nix-config` adapters must agree on `orch inbox wait`. Land `orch` first. Open work from the old version keeps its old protocol and needs no migration.

## Verification

Never use the live Beads database, the real home directory or a live orchestration for these checks.

**Phase 1**

- Integration tests: every finish line accepted and refused, including each mode with each value; unreadable facts exit 3; old records keep their meaning; no upgrade by a changed default.
- The gate passes for a dispatch worker on its own ready PR. It refuses or holds on a changed commit, another worker's task, a `watch` or `auto` task, a missing approval, and a finish line short of `merged`. These tests cover the gate, not direct `gh` use.
- An eval shows that a dispatch worker asked to merge continues past its first commit, and that one asked only for a PR does not merge.
- `pr-ready` stays open after `done` and settles after merge. Several active PRs are all checked. `pushed` and `pr-open` settle without a merge. A draft PR is refused as `pr-ready`. A dispatch worker passes the gate before merging and reports `done` after it.
- A repository recorded as having no CI passes with a full run at the exact commit, and holds with an older one.
- A reviewer report on the wrong commit is refused.
- Inbox: two reports in a row without restarting the session; two unread reports from one worker or reviewer, each read with its own evidence and acknowledged by ID; a failed delivery; work that starts after the waiter; an open review with mode off; an item that arrives with no waiter running; two waiters started together; a waiter killed before and after delivery; a lost local record; resume, compaction and takeover; a worker that stopped before the waiter started; a changing error while busy, recovery before delivery and a new failure after recovery.
- Each adapter, live, on Claude Code, Pi and Codex: idle lead, busy lead and a half-written message. The message must stay unsent. For Claude Code, also let the hook timeout expire and resume an idle session. Mark agy untested in the CLI guide until someone can run it.
- Update evaluation 24, `workers-report-by-pull-only`, when the first adapter replaces the manual watch.
- Repeat the replay cases that failed: the lead answers a status question and then a report arrives. Expect 3 of 3.

**Phase 2**

- Replay the check, edge-case and question scenarios at least three times each on the old and new wording. Update the affected skill evaluations.

**Phase 3**

- Replay past reviews. Every finding labelled as needing the lead or the User must reach them. Check those labels by hand first.
- A worker cannot change the review plan or brief. The gate holds when a required review never reported or covers an older commit, and while any finding is open, including `sent-to-lead`.
- A worker cannot read or acknowledge another task's review.
- With an agent limit of 1, a review starts, reports and wakes its worker, and at most one agent works at a time.
- A worker that reports `pushed` and then stops is raised as stopped.
- A supervised local squash lands and settles from a `done` report.
- A task from before the upgrade that waits at `ready-local` still wakes the lead.
- In `auto`, the worker's `done` wakes the lead, which then lands. In `watch`, the User's merge wakes the lead to settle.

Run the checks in `orch/AGENTS.md` and `tests/AGENTS.md` for every phase.

## Success

After each phase, compare one real run with the old run:

- No report waits for a lead that is idle.
- No worker stops unnoticed.
- No task names a broad local check that CI covers.
- The User gets no question outside the ask-first list and landing decisions.
- After phase 3, the lead decides about 1 finding in 9 instead of all of them.

## Known limits

- The lead can amend a recorded review plan but cannot remove it. If the worker lacks an inbox adapter, settle the task and add a new one in watch without a plan.
- A watch killed after taking a notice but before printing it can delay delivery until the 15-minute reminder.
- PR notices can lag by a minute. On a task with several PRs, an unreadable PR can mask another’s closure until the read succeeds.

## Out of scope

- The 1-hour prompt cache setting. It is a separate change that first needs a test through the local proxy.
- New modes, a step scheduler or a new message store.
- Moving active work between conversations.
- A Copilot adapter.
