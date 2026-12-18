# Dispatch

**Entry:** Agreed work is ready to define or launch. For remote ticket intake first read [Tickets](tickets.md).

1. Keep one outcome through its checkpoints in one ticket, checkout and worker. Split only agreed tasks or PRs. For adjacent small tasks (about ten files each or fewer) propose combining; record agreed or estimated PR count on the epic before launch. Batch one repeated outcome by target. Use `land-pr-change` before splitting dependent changes; place bases and repair ownership in the definitions.
2. Draft the definition with a file tool under `${TMPDIR:-/tmp}/orch/`, not a heredoc. Include agreed decisions and applicable user rules; redact secrets. Write “None” for empty required material except acceptance.

| Section | Contents |
| --- | --- |
| `# Title` and `## Description` | End-to-end outcome and authoritative ticket, ID and URL. |
| `## Acceptance` | Observable criteria, focused files and touched lint/type checks; changed screens and QA depth. Name absence searches and exceptions. Choose `Broad run: <command>` for cross-service, shared-contract, explicit or repo needs; else `Broad run: none: single service` and keep broad gates in CI. |
| `## Design` | Decisions, interfaces and seams, preserved behavior at the task's own base, inputs, prior work and rejected paths. Include sources, prerequisite outputs, transitional seams and protected exclusions. Name migrations including any drop, rewrite, rename or change to an existing migration; additive is default. |
| Deliverables in Design | Explicit external grants and limits. For supervised work, state whether a PR is required, with local review before release and no worker merge. In multi-PR work use non-closing links except the last. Local-only is “None”; tracking grants no publication. |
| `## Required skills` | Optional method names, one bare name per line. |
| `## Targets` | Optional list of repeated targets; scope per-target changes with launch's definition file and nonempty acceptance. |

3. For visual targets require real-browser before/after, an external target-to-image index and PR attachments when applicable; pin after evidence to the reported head. Compare definitions side by side with the spec so acceptance covers each outcome once. Record native blocking edges and linked inputs.
4. Define local work with `orch task add`; pass definition updates for imported work at launch after the re-pull. Record named task-mode overrides at add/import. Operate from the agreed source checkout, default the parent of the common Git dir, not a linked worktree. Pin base and give the landing target when different or unresolved. Use backup refs for recovery points.
5. Run `orch task ls --ready`, launch ready tasks with `orch agent start worker`, and retain returned names and IDs. Default to Pi unless the user chooses otherwise; record a selected model for reviewer independence. If capacity is full, queue oldest first. If a launch is uncertain, inspect before retrying. Hold withdrawn or changed work for resolution.
6. Check the definition the worker received after re-pull, including full tracker authority. Steer corrections on its active task, not through another pull. Report queued prerequisites with their first accepted wave. Keep a dependent merge held through prerequisite settlement and release failure.

**Stop:** Every target is queued or has begun. For supervised work route the next local event; for dispatch brief and yield.
