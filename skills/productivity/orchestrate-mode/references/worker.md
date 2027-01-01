# Define and launch workers

## Choose the stop before launch

Invocation authorizes definitions, worktrees and launches. Preserve layout, agreed scope and blocking order. Load `orch --skill` once and run `orch doctor` before startup or dispatch. On host, tool or Beads refusal stop dispatch. Ask before weakening supervision.

Disclose and reuse open work. Check `orch mode status` and `orch epic history`. For related new work pass `--related <closed-epic>`.

- **No GitHub origin:** start with `--mode dispatch`. For findings and tested commits set task `--mode watch --delivery local` to retain supervision. Stop for unsupported PRs or caps.
- **GitHub origin:** `orch epic start --name <slug> --mode watch` or omit mode to inherit saved settings.

Pass requested settings, parent `--source` or handoff `--from`. Change defaults only on request. Omission preserves settings. Use `--clear-track` or `--clear-max` for explicit removal. Use `--max` with watch or auto. Retry stale intake on a fresh epic only after proving no write. Tracking grants missing ticket creation only.

At `orch task add` or `import`, pin `--mode` and [delivery](../scenarios/deliver.md) (`local|local-squash|pushed|pr-open|pr-ready|merged|released`). Match Design. Before intake choose [worker reviews](review-before-delivery.md) (`--review-plan <path>`: Claude/Codex/Pi inside Herdr only) or lead-run reviews (mandatory for Grok/agy/Copilot). Check `orch epic status` for stalls. Use [selection](selection.md). Example: `{"scopes":[{"name":"main","model":"gpt"},{"name":"visual","model":"claude"}],"rounds":3,"focus":"Use axis-review"}`. `rounds` is the [task cap](review-policy.md). Focus repeats every round; leave out range. Dispatch forbids local squash. Pass `--no-ci` only for repositories without CI.

Check `mode` and `metadata.delivery` with `orch task show <task> --json`. Preserve recorded authority. For missing legacy fields use the original definition or hold.

## Give each worker a complete assignment

Draft a unique Markdown file with a file tool under `${TMPDIR:-/tmp}/orch/`. Redact secrets. Include `# Title`, `## Description` (outcome and inputs), `## Acceptance` (observable evidence) and `## Design` (decisions, exclusions, constraints and deliverable). Use “None” for empty sections except acceptance.

## Launch

1. Workers start in the epic's repository. For another one pass `--repo <path>` at `task add` or `import`, never a second epic. Store the definition as bead fields with `orch task add --mode <mode> --delivery <endpoint> --file <file>` for local work. Import agreed remote tasks through [Tickets](tickets.md). Record native blocking edges and linked inputs, including prerequisites discovered mid-run. Use backup refs for recovery.
2. Run `orch task ls --ready`. Launch ready tasks with `orch agent start worker --task <id> --base <ref> --playbook <name-or-absolute-path>`. Supply `--target` if different or unresolved. Pass imported definitions via `--file` at launch after re-pull. Inherit worker defaults. Override `--model`, `--effort` or `--harness` as needed.
3. [Prepare planned workers](review-before-delivery.md) after plan review. On `no_slot`, log `queued` with `needs=slot`. Release the oldest wait first. Inspect uncertain launches before retrying. Confirm actual startup and check the received definition against full tracker authority. Steer corrections on the active task without re-pulling.
4. Announce multi-task starts and queued prerequisites before waiting. For explicit launch only, include checkout paths and stop. Never claim queued tasks started.
