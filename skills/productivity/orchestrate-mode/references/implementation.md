# Implementation assignments

Extend the [shared definition](worker.md) for code changes. Use [Tickets](tickets.md) for remote intake.

1. Keep all checkpoints for one agreed outcome on one local task bead with one worktree and one implementer. Reuse existing tickets. Create missing tracker tickets only with `--track`. Do not build a PR stack for checkpoints. Split only agreed tasks or PRs, or under the [six-decision rule](supervise.md#decisions). For adjacent small tasks (about ten files each or fewer) propose combining; record agreed or estimated PR count on the epic before launch.
2. Batch one repeated outcome by target. Use `land-pr-change` before splitting dependent changes; record the stack root, each layer's immediate base, landing target and repair owner in its own definition.

| Section | Engineering details |
| --- | --- |
| `# Title` and `## Description` | End-to-end outcome and authoritative ticket, ID and URL. |
| `## Acceptance` | Apply [Decisions](../SKILL.md#decisions). Specify observable criteria, screens, QA depth, absence searches and exceptions. Repository rules first; otherwise focused tests, touched lint/type checks and one test per affected service boundary. Full set once before merge: CI, or without CI the worker on the final commit including latest target; gate uses that result. Name no broad local command CI covers unless the User asks. |
| `## Design` | Decisions, interfaces and seams, preserved behavior at the task's own base, inputs, prior work and rejected paths. Include sources, prerequisite outputs, transitional seams and protected exclusions. Name migrations including any drop, rewrite, rename or change to an existing migration; additive is default. |
| Deliverables in Design | Record permission, limits, target, review plan and release proof. For a local squash name the agreed target and forbid pushes. For repositories with no CI name the full command to run at the final PR head. State external grants and limits. In multi-PR work use non-closing links except the last. Workers own scoped commits, dependency checkpoints and own-branch rewrites unless restricted. Tracking and local work grant no publication, deployment or shared rewrite. |
| `## Targets` | Optional list of repeated targets; scope per-target changes with launch's definition file and nonempty acceptance. |

For visual targets require real-browser before/after, an external target-to-image index and PR attachments when applicable; pin after evidence to the reported head. Compare definitions side by side with the spec so acceptance covers each outcome once. Record native blocking edges and linked inputs.

For a local squash, record the User’s words with `orch task mode <task> manual --file <words>` and pass `--target <branch>` at launch. Resume preserves both. For a batch review target refresh the pinned PR checkout before review. Hold dependent landings until prerequisites settle successfully. Return to [Worker](worker.md#launch).
