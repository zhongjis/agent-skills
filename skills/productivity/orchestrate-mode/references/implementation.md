# Implementation assignments

Extend the [shared definition](delegate.md) for code changes. Use [Tickets](tickets.md) for remote intake.

1. Keep all checkpoints for one agreed outcome on one local task bead with one worktree and one worker. Reuse existing tickets. Create missing tracker tickets only with `--track`. Do not build a PR stack for checkpoints. Split only agreed tasks or PRs. For adjacent small tasks (about ten files each or fewer) propose combining; record agreed or estimated PR count on the epic before launch.
2. Batch one repeated outcome by target. Use `land-pr-change` before splitting dependent changes; record the stack root, each layer's immediate base, landing target and repair owner in its own definition.

| Section | Engineering details |
| --- | --- |
| `# Title` and `## Description` | End-to-end outcome and authoritative ticket, ID and URL. |
| `## Acceptance` | Observable criteria, focused files and touched lint/type checks; changed screens and QA depth. Name absence searches and exceptions. Choose `Broad run: <command>` for cross-service, shared-contract, explicit or repo needs; else `Broad run: none: single service` and keep broad gates in CI. |
| `## Design` | Decisions, interfaces and seams, preserved behavior at the task's own base, inputs, prior work and rejected paths. Include sources, prerequisite outputs, transitional seams and protected exclusions. Name migrations including any drop, rewrite, rename or change to an existing migration; additive is default. |
| Deliverables in Design | For supervised work, record `PR`, `None` (retain the branch), or `Squash into local <target> after review; no push`. Agree on the local target before launch. Use `None` in dispatch. State external grants and limits. In multi-PR work use non-closing links except the last. Dispatching agreed implementation authorizes scoped local commits and dependency checkpoints. Workers own local commits and own-branch rewrites unless restricted. Tracking and local work grant no publication, deployment or shared rewrite. |
| `## Targets` | Optional list of repeated targets; scope per-target changes with launch's definition file and nonempty acceptance. |

For visual targets require real-browser before/after, an external target-to-image index and PR attachments when applicable; pin after evidence to the reported head. Compare definitions side by side with the spec so acceptance covers each outcome once. Record native blocking edges and linked inputs.

For a local squash, add `--delivery local-squash --target <branch>` to the worker launch. Resume preserves both. For a batch review target refresh the pinned PR checkout before review. Hold dependent landings until prerequisites settle successfully. Return to [Delegate](delegate.md#launch).
