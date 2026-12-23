# Define and launch workers

## Choose the stop before launch

Invocation authorizes definitions, worktrees and launches. Preserve layout, agreed scope and blocking order. Load `orch --skill` once and run `orch doctor` before startup or dispatch. On host, tool or Beads refusal stop dispatch. Ask before weakening supervision.

Disclose and reuse open work. Check `orch mode status` and `orch epic history`. For related new work pass `--related <closed-epic>`.

- **No GitHub origin:** `orch epic start --name <slug> --mode dispatch`. Epic watch/auto would fail. For findings and tested commits explicitly use `orch task add --mode watch --delivery none --file <file>` (or import with both flags). This preserves local supervision. Stop for unsupported PRs or caps.
- **GitHub origin:** `orch epic start --name <slug> --mode watch` or omit mode to inherit saved settings.

Pass requested settings, parent `--source` or handoff `--from`. Change defaults only on request. Omission preserves settings. Use `--clear-track` or `--clear-max` for explicit removal. Use `--max` with watch or auto. Retry stale intake on a fresh epic only after proving no write. Tracking grants missing ticket creation only.

Record both `--mode` and `--delivery none|pr|local-squash` at `orch task add` or `import` for each task. Match Design.

- Explicit launch only uses `dispatch` with deliverable `None`. Use a task override on a supervised epic.
- Findings and local commits use `watch` with `None`. For authorized delivery use [Delivery](../scenarios/deliver.md).
- Check `mode` and `metadata.delivery` with `orch task show <task> --json`. Preserve both. Explain incompatible requests before changing authority.

## Give each worker a complete assignment

Draft a unique Markdown file with a file tool under `${TMPDIR:-/tmp}/orch/`. Redact secrets. Include `# Title`, `## Description` (outcome and inputs), `## Acceptance` (observable evidence) and `## Design` (decisions, exclusions, constraints and deliverable). Use “None” for empty sections except acceptance.

## Launch

1. Use the agreed source checkout, normally the parent of the common Git directory. Store the definition as bead fields with `orch task add --mode <mode> --delivery <endpoint> --file <file>` for local work. Import agreed remote tasks through [Tickets](tickets.md). Record native blocking edges and linked inputs, including prerequisites discovered mid-run. Use backup refs for recovery.
2. Run `orch task ls --ready`. Launch ready tasks with `orch agent start worker --task <id> --base <ref> --playbook <name-or-absolute-path>`. Supply `--target` if different or unresolved. Pass imported definitions via `--file` at launch after re-pull. Default to Pi unless the user chooses otherwise. Record the model for reviewer independence.
3. Retain names and IDs. On `no_slot`, log `queued` with `needs=slot`. Release the oldest wait first. Inspect uncertain launches before retrying. Confirm actual startup and check the received definition against full tracker authority. Steer corrections on the active task without re-pulling.
4. Announce multi-task starts and queued prerequisites before waiting. For explicit launch only, include checkout paths and stop. Never claim queued tasks started.
