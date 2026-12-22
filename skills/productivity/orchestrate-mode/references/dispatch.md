# Dispatch

**Entry:** Agreed work is ready to define or launch. For remote ticket intake first read [Tickets](tickets.md).

1. Keep all checkpoints for one agreed outcome in one ticket, one worktree and one worker. Do not build a PR stack for checkpoints. Split only agreed tasks or PRs. For adjacent small tasks (about ten files each or fewer) propose combining; record agreed or estimated PR count on the epic before launch.
2. Batch one repeated outcome by target. Use `land-pr-change` before splitting dependent changes; record the stack root, each layer's immediate base, landing target and repair owner in its own definition.
3. Draft the definition with a file tool under `${TMPDIR:-/tmp}/orch/`, not a heredoc. Include agreed decisions and applicable user rules; redact secrets. Write “None” for empty required material except acceptance.

| Section | Contents |
| --- | --- |
| `# Title` and `## Description` | End-to-end outcome and authoritative ticket, ID and URL. |
| `## Acceptance` | Observable criteria, focused files and touched lint/type checks; changed screens and QA depth. Name absence searches and exceptions. Choose `Broad run: <command>` for cross-service, shared-contract, explicit or repo needs; else `Broad run: none: single service` and keep broad gates in CI. |
| `## Design` | Decisions, interfaces and seams, preserved behavior at the task's own base, inputs, prior work and rejected paths. Include sources, prerequisite outputs, transitional seams and protected exclusions. Name migrations including any drop, rewrite, rename or change to an existing migration; additive is default. |
| Deliverables in Design | For supervised work, record `PR`, `None` (retain the branch), or `Squash into local <target> after review; no push`. Agree on the local target before launch. Use `None` in dispatch. State external grants and limits. In multi-PR work use non-closing links except the last. Dispatching agreed implementation authorizes scoped local commits and dependency checkpoints. Workers own local commits and own-branch rewrites unless restricted. Tracking and local work grant no publication, deployment or shared rewrite. |
| `## Targets` | Optional list of repeated targets; scope per-target changes with launch's definition file and nonempty acceptance. |

4. For visual targets require real-browser before/after, an external target-to-image index and PR attachments when applicable; pin after evidence to the reported head. Compare definitions side by side with the spec so acceptance covers each outcome once. Record native blocking edges and linked inputs.
5. Define local work with `orch task add`; pass definition updates for imported work at launch after the re-pull. Record named task-mode overrides at add/import. Operate from the agreed source checkout, default the parent of the common Git dir, not a linked worktree. Pin base and give the landing target when different or unresolved.
6. Use backup refs for recovery points.
7. Run `orch task ls --ready`. Choose `bug-fix` for broken behavior, `feature` for new behavior, `refactoring` for structural changes or `investigation` for an answer. Otherwise [write a playbook](writing-playbooks.md). Launch with `orch agent start worker --task <id> --playbook <name-or-absolute-path>`, and retain returned names and IDs. For a supervised local squash, add `--delivery local-squash --target <branch>` to the worker launch. Resume preserves both. Default to Pi unless the user chooses otherwise; record the model for reviewer independence. On `no_slot`, log `queued` with `needs=slot`. Wait for capacity before retrying; release the oldest wait first.
8. If a launch is uncertain, inspect before retrying. Confirm each worker actually started before counting it in the wave.
9. Check the definition the worker received after re-pull, including full tracker authority. Steer corrections on its active task, not through another pull. For a batch review target, refresh the pinned PR checkout before review. Report queued prerequisites with their first accepted wave. Hold dependent landings until prerequisites settle successfully.
10. On prerequisite release failure, pause running dependents.

**Stop:** Every target is queued or has begun. Follow the mode’s brief rule, then route the next supervised event or yield in dispatch.
