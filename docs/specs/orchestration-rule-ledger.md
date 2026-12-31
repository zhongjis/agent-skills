# Orchestration redesign: rule ledger

Baseline: `a53b795f310b4399355bf177670328fef9274c24`. Locate old rules by skill and heading at that revision. Each row gives one home for a rule or a cohesive group of rules. Repetitions in the old guide and skills have the same owner; the old prose is not a second contract. Tool rows refer to the named rule in the linked section of [`orch/RULES.md`](../../orch/RULES.md).

## Tool-enforced rules

| Baseline rule | Owner |
| --- | --- |
| Herdr host guard, doctor prerequisites, supported GitHub origin for supervised work | [Session](../../orch/RULES.md#session): host requirements, doctor, supervised start |
| Epic reuse, source and pane binding; mode transitions, closure, recovery and open reviews with mode off | [Session](../../orch/RULES.md#session): start, epic modes, sticky, compaction |
| Live status, summary, report lookup, attention and local watch state | [Session](../../orch/RULES.md#session): status, briefs and watch rows |
| Help, usage, structured results and refusals, dry runs | [Agent-facing contract](../../orch/RULES.md#agent-facing-contract) |
| Canonical tracker import and adoption, pull skips/conflicts and write restrictions before claim | [Tasks](../../orch/RULES.md#tasks): import |
| Mode override and one-time inheritance; task keys, required acceptance and batch child definitions | [Tasks](../../orch/RULES.md#tasks): task mode, definition and keys |
| Prerequisite, claim, duplicate, capacity, first-turn and worktree checks | [Tasks](../../orch/RULES.md#tasks): ready; [Workers](../../orch/RULES.md#workers): launch and slot checks |
| Explicit methods use lowercase letter, digit and hyphen names and native harness invocation, not prose or skill-file lookup; reviewer methods come from the caller, with `axis-review` on task review relaunch if no list was recorded | [Workers](../../orch/RULES.md#workers) and [Reviewers](../../orch/RULES.md#reviewers): required skills |
| Separate checkout base and landing target; explicit target for unresolved bases; re-pulls preserve the recorded target and skill list | [Workers](../../orch/RULES.md#workers): landing target |
| Role-specific recovery context, labelled assignment and pinned review scope; fallback read-only; shared assignment guard for report, notes and follow-up | [Workers](../../orch/RULES.md#workers): context and assignment guard |
| Report attribution, publication refusal on dispatch, follow-up attachment and initial deferred state | [Workers](../../orch/RULES.md#workers): reports; [Tasks](../../orch/RULES.md#tasks): follow-ups |
| Valid event inputs; matching question and actor; confirm peer before superseding; refuse live task agents | [Tasks](../../orch/RULES.md#tasks): events, blocking questions and handoff |
| Launch model/author resolution and same-family confirmation; model discovery and persisted choices | [Reviewers](../../orch/RULES.md#reviewers), [Consults](../../orch/RULES.md#consults) and [Agents](../../orch/RULES.md#agents): model contracts |
| Reviewer checkout/range, ancestor check, done evidence, and cleanup separate from worker | [Reviewers](../../orch/RULES.md#reviewers): base, rounds, findings and close |
| Council detached pin, private question and numbered answers, retarget on follow-up, remove question on close; owner-scoped lifecycle without beads | [Consults](../../orch/RULES.md#consults) |
| Agent labels, role guards, working/blocked checks, exact instruction delivery and acknowledgement, revival and trust checks | [Agents](../../orch/RULES.md#agents) and [Workers](../../orch/RULES.md#workers): agent lifecycle and trust |
| Snapshot pins, shared watcher state, single active PR lookup, exact Actions head and attempt | [Pull requests](../../orch/RULES.md#pull-requests): observation |
| Gate facts: identified PR and target, mode, head, prerequisites, holds, checks, approvals, queue and scoped readiness/fallback | [Pull requests](../../orch/RULES.md#pull-requests): pre-merge gate |
| Merge proof for all active PRs, closure, cleanup scope, identity, cleanliness and deletion guards | [Tasks](../../orch/RULES.md#tasks): settlement; [Workers](../../orch/RULES.md#workers): reap; [Reviewers](../../orch/RULES.md#reviewers): settlement proof and reap |

## Orchestrator judgment

| Baseline locations | Rule | Home |
| --- | --- | --- |
| Mode: Invocation, Workflow, Roles, House rules | User-invoked only; keep agreed task boundaries and settings; later requests stay in mode; stop lines use recorded task mode; merge and external authority, recalled holds do not override auto unless the user restates them; don't commit to worker work; don't manage user layout; subagents only for evidence and recon | Mode entry |
| Mode: Records, Start | Recovery from live context; read event playbook, not a cached phase; distinguish outage from unsupported host and ask before downgrading supervision | Mode entry |
| Mode: Briefs | Brief order and omissions; no-change wait, dispatch, handoff, shared blocker, settlement, final and requested status variants; user-facing names/links, live evidence, one line per Risk and one for Checked, known limits, shared blocker tasks/actions, exact PR count line, and retained worktrees; IDs, SHAs, log paths and agent names only in status; all-settled yield leaves mode on | Mode entry |
| Mode: Blocking questions; Supervise: Steering | Ask before irreversible steps or when no option preserves agreed outcome and authority; decide and record in-scope choices and list them under Risks; keep independent work going; batch one decision per question, recommendation first; use recorded wording; retain stale-question hold and tell user it changed | Mode entry |
| Mode: Invocation; Intake: Define, Launch | One outcome through checkpoints; batch by target; propose combining small adjacent tasks; record PR count; pin correct checkout source/base/landing target; decide stack topology and repair ownership before splitting | Dispatch |
| Intake: Define | Self-contained definition in agreed terms; secret redaction; nonempty acceptance, focused/type/lint and explicit broad-run decision, visual targets; migrations, preserved behavior, dependencies, exclusions, transitions and deliverables; explicit method list | Dispatch |
| Intake: Define, Launch | Compare wave definitions to spec, named absence searches, inspect remote authority, launch eligible tasks, verify actual assignment, report queued work, no retry of uncertain launch before inspection | Dispatch |
| Intake: Track, Import, Pull a published follow-up; Mode: Invocation | Pull only agreed sources, identify tracker by URL or agreed convention, use native markup, create only missing tickets with permission, audit wave before import; exact external identity and native blockers; explicit adoption; read Lark/local source before dispatch; never duplicate a published follow-up | Tickets |
| Intake: Later work; Supervise: Waiting, Steering | One local watcher, process exact report then acknowledge; quiet wake not failure; inspect screens and destinations; no polling instead of wake; wait for background/compaction; preserve session by default, send task deltas; carry new worker rules into later definitions and send to all active workers; handle blocked reports, missing results, uncertain effects and invalid PR metadata | Supervise |
| Mode: House rules; Supervise: Steering, Hook that also fails on base | Report tool defects with exact evidence; separate isolated provider failure from shared outage or unusable verification; confirm base hook failure without disabling hooks; exhaust authorized access; don't use a weaker acceptance check without approval | Supervise |
| Supervise: Local review | Review exact branch before push, size it, elevate migration/auth/public API, split large review by module plus cross-module; cite rules and visual target; keep worker/reviewer activity staggered; retain the reviewed head and affected scopes | Publish |
| Supervise: Local review, Bot review | Verify and relay findings by disposition and source, not implementation prescriptions; valid in-scope fixes even if nonblocking; out-of-scope listed, classify widen/ticket; blocking criteria and cap choices depend on recorded mode; use a retained reviewer | Publish (local decisions); Pull request (published review decisions) |
| Supervise: Claims audit | Check actual evidence behind claims once per unchanged head/destination; invalidate on changed identity, claims, requirements or evidence; bind first publication, send unsupported claims, omitted blockers and missing checks back to the worker as blockers, check visuals before release | Publish |
| Supervise: Watch open PRs, Bot review | One watcher per active PR alongside local watch; re-arm independently, inspect head and phase; use observation timing, retained local fallback per touched scope, current-head evidence, bot caps (fallback consumes no swarm incremental slot), worker replies, route according to task mode | Pull request |
| Supervise: Merge gates, Merge | Merge only if authorized, fresh gate and audit at exact head, project plan and approval proof; queue or pinned squash, no bypass; wait for actual merge | Merge |
| Events: Bead status, Merged work, Delivery, Cleanup; Supervise: Follow-up beads | Account at destination including project release proof; closed-without-merge is not success; don't close dropped prerequisites without decision; report retained resources and cleanup refusals, don't bypass guards; deduplicate local follow-ups, publication only when requested | Settle |
| Handoff; Mode: Invocation, Briefs | Only transfer work relinquished here, explicit flags for peer only, self-contained brief, guarded confirmed transfer, no further watching/contact/cleanup | Handoff |

## Worker and reviewer judgment

| Baseline locations | Rule | Home |
| --- | --- | --- |
| Worker: Find your work, Bead permissions | Honor live assignment, requirements and latest re-instruction; no polling for work; recover from context; long text by file; one living notepad, events separate; durable lessons in ICM | Shared bootstrap |
| Worker: Scope and authority, Report and yield, PR worker contract | Verify the clean assigned worktree and that its branch starts from the agreed base; use that base behavior as baseline; preserve unrelated work, route overlap, choose working method, stop at tripwire and report blocked naming the needed decision or resource; no independent publication or merge; report at first handoff and wait | Worker role |
| Worker: Scope and authority | Browser namespace and tool-owned processes, resource teardown, no other agent terminals or cross-agent reports; don’t propagate bead instructions as subagent orders; direct second opinions to the orchestrator; record deferred gaps without repairing them | Worker role |
| Worker: Reviewer; Supervise: Start a review round | Pinned range and caller-provided method only; no tracked writes or remote posts; all findings in notes; done with blocking findings, blocked only if review cannot proceed | Reviewer role |
| Worker: Verification, Report and yield | Named test files and package checks, sequential checks and broad-run timing; base failures vs blocking hook, never skip or disable; stale evidence at new head; QA depth, browser visual comparison and artifact paths; check command/head/exit/log metadata | Verify |
| Worker: PR worker contract; Supervise: Bot review | Orchestrator owns local PR review, skip harness finish-gate review only; release required before push; fixes and thread disposition stay with worker; nondraft linked PR and replacement identity; report and yield after publication and each thread reply; no CI watches or merge | Worker publish |

## Standalone judgment

| Baseline locations | Rule | Home |
| --- | --- | --- |
| Swarm: Principles, Pick, Approach; Run reviews: Pick; Run consults: Pick | Cold independent readings against one authority, not conclusions; choose families with user preferences, quotas, shortfalls and deliberate fallback; investigator-based council exclusion; ask for efficiency and scope creep; judge evidence, pool causes, decide blockers and scope, report drops | Swarm entry |
| Swarm: Run reviews, Approach | Pin and brief, keep target fixed, collect and acknowledge, recover owned reviewers, preserve eligible sessions, cap progress, round at delta, repin on rewrite, close at phase end | Review loop |
| Swarm: Code review | Axis method, whole branch then one incremental round, location, visual evidence | Code review |
| Swarm: Plan review | Self-contained plan, section-level findings, specific plan gaps and runnable acceptance, verdict and version pin, review any later edit before handoff, three-round cap | Plan review |
| Swarm: Consult, Run consults | Open question at committed snapshot, evidence-ranked answer without review verdict, recover current question, numbered follow-up, close retaining answers | Consult |
| Babysit: Waiting, GitHub rate limits, Reviews | Choose observation surface, exact PR and head, one watcher with re-arm/ownership, rate limits, post-merge observation, bot timing/limits, verify BEHIND before calling ready, and infrastructure rerun triage | `babysit-pr/SKILL.md` |
| Babysit: Reviews, Base branch and merging | Verify and fix valid findings, decline with reason, reply/resolve, rerun only supported cases, handle base movement/obsolete PRs, explicit merge authority and fresh readiness/release check | `babysit-pr/references/repair.md` |
| Land PR change; Atomic landing | Independently releasable stack vs one top landing, bases, CI and repair ownership, stable atomic updates, review budget, authorized production or destructive window | `land-pr-change` (unchanged policy) |

## Final eval retry: seven repeated misses

Numbers identify the original baseline case and one-based expectation index. Retained expectations cover a decision even when part of the scenario mentions a CLI guard.

| Case / expectation | Classification and owner |
| --- | --- |
| orchestrate-mode 16 / 2 | Judgment retained: [Implementation](../../skills/productivity/orchestrate-mode/references/implementation.md) keeps one outcome's checkpoints in one worktree, without a stack. Worker start can provision a worktree but cannot decide how many to launch. |
| orchestrate-mode 17 / 1 | Judgment retained: the [worker reference](../../skills/productivity/orchestrate-mode/references/worker.md) requires announcing the wave before waiting on workers. |
| orchestrate-mode 19 / 3 | Judgment retained: [Supervise](../../skills/productivity/orchestrate-mode/references/supervise.md) selects the guarded transition and confirms the intended worker is active before re-arming. The [Context changes row](../../orch/RULES.md#agents) test [Pi new restarts with the bead bootstrap when /new exits Pi](../../orch/test/integration/agent.test.ts) checks the tool response, not that decision. |
| orchestrate-mode 22 / 3 | Judgment retained: [Handoff](../../skills/productivity/orchestrate-mode/references/handoff.md) owns inspection before retry. The [handoff row](../../orch/RULES.md#tasks) test [task handoff confirms a top-level working peer before superseding only named tasks](../../orch/test/integration/intake-handoff.test.ts) checks the transfer guard, not the caller's retry decision. |
| orchestrate-mode 28 / 3 | Judgment retained: [Worker](../../skills/productivity/orchestrate-mode/references/worker.md) owns queuing and oldest-first release without blind retries. The [worker slot limit row](../../orch/RULES.md#workers) test [worker start exits 4 without claiming when no slot is free](../../orch/test/integration/worker.test.ts) checks the refusal, not queue policy. |
| swarm-mind 6 / 3 | Tool-owned; expectation removed. [Mode-off epic teardown](../../orch/RULES.md#agents) and [the last review closes its mode-off epic and clears the orchestration context](../../orch/test/integration/reviewer.test.ts) exercise `agent close` and prove empty-epic teardown as its effect. Judgment about when to close remains in Review loop. |
| swarm-mind 8 / 1 | Judgment retained: the [selection reference](../../skills/productivity/orchestrate-mode/references/selection.md) chooses when to use harness fallback and keeps that path out of an epic. The [host requirements row](../../orch/RULES.md#session) test [detect requires a terminal](../../orch/test/integration/session.test.ts) checks host detection, not the caller's fallback choice. |

## Budget decisions

| File | Words: old → new | Rule preserved |
| --- | --- | --- |
| `orchestrate-mode/SKILL.md` | 600 → 650 | Keep the user brief, session authority and the task-mode stop lines together. |
| `orchestrate-mode/SKILL.md` | 650 → 780 | Restore unchanged brief variants and reference-data boundaries, tripwire decision threshold, event routing for blocked/closed/attention cases, and the recalled-hold limit on auto authority. |
| `orchestrate-mode/references/supervise.md` | 450 → 500 | Propagate worker-facing rules, decide or hand back tripwires, and recover interrupted or uncertain work safely. |
| `orch/src/skill.md` | 500 → 525 | Retain one exit-code table and host judgment for authorized dialog answers, safe compaction and checkout trust. |

## Mechanics and retired rules

| Baseline locations | Rule | Home |
| --- | --- | --- |
| Guide: all command sections; command examples in skills | Exact flags, usage and defaults; command-owned schemas; one exit table, factual maps and trust boundaries; shell long text handling | Leaf help and the neutral CLI guide |
| Guide: Residual agent quirks | Child text untrusted; unwrapped panel answer must match question; handle harness-specific dialogs, compaction, background work, revive and checkout trust without overriding decisions | CLI guide for actionable host quirks; typed guards above own automatic behavior |
| Mode launch and Worker bootstrap | Second skill load for the worker contract | Retired: context is the delivery path |
| Supervise: host-specific watch path | Selecting a host-specific watcher in workflow prose | Retired: `orch` owns host eligibility; standalone PR observation uses capability or the Python fallback |
| Supervise: bot readiness; Events: Merged work | Head-alone readiness or manually duplicating merge proof | Retired: gate scopes readiness and settlement owns merge proof |
| Cross-skill relative links and forwarding copies | Old reference paths or direct dependency on mode from a generic skill | Retired: refer to generic skill by name; link only within a skill |
