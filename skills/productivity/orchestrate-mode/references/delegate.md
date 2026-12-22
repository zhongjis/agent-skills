# Delegate and collect

Use this for worker assignments, including implementation after [delivery planning](delivery.md). Reviewers and councils follow swarm-mind.

## Choose the stop before launch

Invocation authorizes definitions, worktrees and launches. Preserve layout, agreed scope and blocking order. Load `orch --skill` once and run `orch doctor` before startup or dispatch. On host, tool or Beads refusal stop dispatch. Ask before weakening supervision.

Reuse the terminal's epic. For a new epic choose by origin first:

- **No GitHub origin:** `orch epic start --name <slug> --mode dispatch`. Epic watch/auto would fail. For findings and tested commits explicitly use `orch task add --mode watch --file <file>` (or import with watch). This preserves local supervision. Stop for unsupported PRs or caps.
- **GitHub origin:** `orch epic start --name <slug> --mode watch` unless another default was requested. The CLI defaults to dispatch when omitted.

Pass requested settings, parent `--source` or handoff `--from`. Change defaults only on request, carrying retained settings. Use `--max` with watch or auto. Tracking grants missing ticket creation only.

Select each new task's mode **at add or import**, using `--mode` to override a different epic default.

- Explicit launch only uses `dispatch` with deliverable `None`. Use a task override on a supervised epic.
- Findings and local commits use `watch` with `None`. For authorized delivery use [Delivery](delivery.md).
- Use `orch task show <task> --json` to check each recorded mode and preserve it. If an earlier dispatch cannot satisfy a new request, explain the limit before changing authority.

## Give each worker a complete assignment

Draft a unique Markdown file with a file tool under `${TMPDIR:-/tmp}/orch/`. Redact secrets. Include `# Title`, `## Description` (outcome and inputs), `## Acceptance` (observable evidence) and `## Design` (decisions, exclusions, constraints and deliverable). Use “None” for empty sections except acceptance.

For investigations, name the question and evidence sources. For comparisons, pin the same inputs and evaluation method, give each worker separate output and define how to compare results. Keep reports outside worktrees. For engineering tasks apply [Implementation](implementation.md).

## Launch

1. Use the agreed source checkout, normally the parent of the common Git directory. Store the definition as bead fields with `orch task add --file <file>` for local work. Import agreed remote tasks through [Tickets](tickets.md). Record native blocking edges and linked inputs, including prerequisites discovered mid-run. Use backup refs for recovery.
2. Run `orch task ls --ready`. Launch ready tasks with `orch agent start worker --task <id> --base <ref> --playbook <name-or-absolute-path>`. Supply `--target` if different or unresolved. Pass imported definitions via `--file` at launch after re-pull. Default to Pi unless the user chooses otherwise. Record the model for reviewer independence.
3. Retain names and IDs. On `no_slot`, log `queued` with `needs=slot`. Release the oldest wait first. Inspect uncertain launches before retrying. Confirm actual startup and check the received definition against full tracker authority. Steer corrections on the active task without re-pulling.
4. Announce multi-task starts and queued prerequisites before waiting. For explicit launch only, include checkout paths and stop. Never claim queued tasks started.

## Collect

[Supervise](supervise.md) until the requested result is verified. For `done`, read the artifact itself, check claims against sources and compare inputs. Request missing evidence. Distinguish execution errors from negative results. Settle verified tasks through [Settle](settle.md) and return one synthesis with evidence, gaps and retained artifacts. For code, follow [Delivery](delivery.md) at the reported head.
