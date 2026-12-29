# Name `orch` commands by entity

**Command contract** — Supersedes only the command names and syntax in [agent consolidation](orch-agent-consolidation.md). That spec still governs role lifecycles and safety.

[Epics, task modes and merge authority](orch-epic-modes.md) supersedes this spec's epic lookup, mode, lifetime and output contract. [Finish lines](orch-inbox-and-finish-lines.md#finish-lines) governs task intake, exact-head readiness, completion reports and settlement.

## Problem Statement

Callers learn two names for the same thing: the CLI calls an epic a “session,” but the harness also has its own session. Commands such as context retrieval and GitHub observation group operations by mechanism rather than naming what they act on.

## Solution

Use `orch <entity> <action> [variant] [subject]`. An entity is tracked by ID and has a lifecycle `orch` owns: `epic`, `task`, or `agent`. Worker, reviewer and council stay variants of `agent start`. `gh` observes external services. `inbox wait [--deliver <command>]` observes recipient items; `agent result <name> --report <id>` reads one. Neither observation namespace creates an entity. Meta commands such as `doctor` and `--skill` live at the root.

## Output formats

Structured commands default to text for humans and unknown callers, and one JSON value on stdout for detected agents. A harness session variable or Codex tool call ID signals an agent. Redirects and Herdr terminal IDs alone do not. `--text` and `--json` override detection and are mutually exclusive. Scripts parsing a result must choose explicitly. Preserve JSON schemas and exit semantics. Diagnostics go to stderr. Errors use the selected format, including usage failures. Warnings may accompany an error. Some commands return a result even on nonzero exit.

`--skill`, `agent context`, `epic context`, `agent screen`, `mode resume` and `inbox wait` preserve their native content or hook protocols and reject both flags. Human output can be silent for mutations without a useful receipt.

## Implementation Decisions

Invocations below omit the `orch` prefix unless needed for clarity.

| Old | New |
| --- | --- |
| `orch session <verb>` | `orch epic <action>`, except for doctor and agent context below. |
| `session init [--scoped\|--watch\|--auto]` | `epic start [--mode scoped\|dispatch\|watch\|auto]`. Default `dispatch`; `--max` still requires watch or auto. |
| `session off` | `epic stop`. |
| `session doctor` | `orch doctor`. |
| `session status --all-sessions` | `epic status --all`. |
| `session watch --bead <id>` | `epic watch --task <id>`. |
| `session context orchestrator` · `session context agent` | `epic context` (no positional argument) · `agent context`. |
| `task ready [--epic]` | `task ls [--ready] [--epic]`. `--ready` preserves the old selection and output; otherwise list all task beads in the epic with their status. |
| `agent list [--role]` · `agent read <name> [--lines]` · `agent stop <name>` | `agent ls [--role]` · `agent screen <name> [--lines]` · `agent kill <name>`. Kill removes the process and resume data; it keeps the checkout. |
| `agent send --fresh` | `agent send --clear`. |
| `task answer` required `--question`; `task log --event decided` accepted `by=`, `q=` and `a=` | `task answer <task> --by user\|orchestrator [--question <id>] --file <path>`. Without `--question`, only the orchestrator can record a decision, using a file with `## Question` and `## Answer` sections. The `event=decided by=orchestrator q=… a=…` record stays the same; `task log` no longer accepts `decided`. |
| `task handoff [--watch\|--auto]`; `--track` alone started a peer orchestrator | `task handoff [--mode plain\|dispatch\|watch\|auto]`. Default `plain`; use `--mode dispatch --track` for tracking without supervision. `--track` requires a non-plain mode; `--max` requires watch or auto. |
| `gh status` or `gh watch` with `--pr`, `--task` or `--commit` | For each action, use `pr (<pr> \| --task <task>) [--repo]` or `commit <sha> [--repo] [--workflow]`. Teach `pr --task <task>` for task-backed PRs and positional PRs for standalone use. `--until` belongs only to `watch pr`; both watches take `--interval` and `--timeout`. |
| `kind` in harness-facing output and guide; bead metadata `agent_kind` | `harness` in user-visible JSON and prose; `agent_harness` in bead metadata. Report `--kind` is unchanged. |
| Send help describes a pointer; compact help describes one line of keep instructions | `agent send` delivers a context pointer to the recorded comment. `agent compact --file` supplies the prompt describing what the summary must preserve. |
| Reviewer and council family selection | Both take `--author <agent\|family>` and `--confirm-same-model-family`. The recorded task model wins for task reviews; otherwise use an explicit author, the owned task worker’s terminal family, the task’s recorded fixed harness, or the terminal-only caller family, in that order when applicable. Confirmation is recorded, displayed by `agent ls`, and reused for rounds and follow-ups. Workers do not exclude a family. |
| Worker assignment | First launch takes `--playbook` with a built-in name or absolute Markdown path. Relaunch can reuse the saved text. See [assignment ownership](../adr/0003-orch-assignment-playbooks.md). |
| Worker `--base` help describes the launch base | The base ref starts the review range. Its branch defaults the landing target unless overridden or already recorded. Gate checks the open PR base; settlement checks the merge commit on the recorded or final stack target. It is required unless the task already records one. |

## Unchanged

- Keep `--file`, `--target`, `watch`, `--after`, `--once`, `task log --event` for other events, `task ack`, `agent result`, `agent revive`, `agent send --handoff`, and `--dry-run`.
- Preserve guards, refusal and exit codes, and Python-compatible GitHub watcher errors. Keep mode and report/event comments, terminal labels, and `ORCH_EPIC` / `ORCH_MAX` output byte-compatible.

## Migration

Cut over the CLI, guide, skills, docs, fixtures and the `herdr-app` panda-focus integrations in `nix-config` together. The integrations use `orch epic context`, `orch agent context` and the `orch epic status --live` hint. Ship no aliases: retired invocations fail with usage exit 2.

## Model routing and review

Home Manager supplies `$XDG_CONFIG_HOME/orch/config.toml` (default `~/.config/orch/config.toml`).

```toml
[worker.default]
harness = "pi"
model = "cliproxyapi/gpt-6.3-astra"
effort = "medium"

[claude]
harness = "claude"
model = "claude-opus-5-6"
effort = "medium"

[claude.review.main]
model = "claude-sonnet-5-6"
effort = "high"

[gpt]
harness = "codex"
model = "gpt-6.3-astra"
effort = "medium"

[gemini]
harness = "agy"
model = "gemini-4-neon"
effort = "xhigh"
enabled = false

[grok]
harness = "grok"
model = "grok-4.7"
effort = "high"

[review.main]
order = ["gpt", "claude", "gemini", "grok"]
allow_author = false

[review.visual]
order = ["gemini", "claude"]
allow_author = true
optional = true
```

- `orch config show` exposes the settings to the orchestrator. Without settings, workers use Pi and other roles supply exact models and harnesses. Only workers without a model inherit worker defaults.
- `--model claude` resolves the Claude preset. Only reviewer launches apply review overrides. Scope `visual` selects visual settings. Unscoped, module and cross-cutting reviews use main settings. Unspecified fields inherit. Exact IDs bypass alias model and effort. Explicit `--harness` and `--effort` override defaults.
- Each family can specify ordered alternatives, e.g. `[[gpt.fallback]]` with `harness = "pi"` and `model = "openai/gpt-6.3-astra"`. Keep fallback within the chosen family. Skip unavailable candidates before launch. Never retry uncertain launches or switch an existing session. Pin native settings on dispatch and at review plan intake or amendment.
- The orchestrator chooses the first available model in configured order. Skip disabled aliases. For main reviews exclude the author family unless only that family qualifies, then explicitly confirm. Visual review can share the author's family. If both configured visual candidates are unavailable, disclose the skip before recording the plan. Keep worker browser QA mandatory. A recorded scope remains required until completion or a reasoned amendment.
- Reviewers inspect real interactions, representative data and relevant viewports independently at the pinned head. Capture screenshots and compare with targets. Report blocked when inspection cannot run. See [planned reviews](orch-inbox-and-finish-lines.md#flow).
