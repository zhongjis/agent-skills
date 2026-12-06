# Agent quirks

Read Every kind, the selected kind and Hibernated or finished workers. `<name>` is the agent terminal name. `orch agent <name> info` reports kind, family, lifecycle, bead and worktree; `orch agent <name> read` reads its screen/history.

## Hibernated or finished workers

Workers start without hibernate=ok. `orch worker reap <task> --keep-agent` labels only confirmed non-Codex agents after resource cleanup. The sidebar can then park idle Pi/Claude after 5 minutes. A finished terminal labelled hibernated is parked, not a result or crash; resume retains the session identity. Restart-finished terminals may retain resume without hibernated.

Use `orch agent <name> steer --file <instr.md>` for every later instruction: it records the full text on the bead and delivers a pointer, reviving a finished resumable agent first. `--new-context` repeats skill activation after new. `orch agent <name> revive` returns the replacement address; use that returned address. Never revive Codex. For a review's next head use `orch reviewer round <review> --target <commit>` instead: ancestry and the incremental scope are guarded.

Exit 1 is refusal, 2 usage, 3 uncertain (inspect before retry), 4 no slot on launch. A visible dialog needs inspection, not forced delivery.

## Every kind

- Non-Pi bootstrap loads orchestrate-worker, runs bd prime and bd show and works the assigned bead. Pi has prompt skill triggers below.
- Slash commands must be typed as keys, not sent as chat (`hc send` wraps terminal messages). Use `orch agent <name> compact [--file <keep.md>]`, `new`, or `handoff --file <h.md>`: the CLI types the kind-specific sequence and confirms it. These refuse a working turn unless `orch agent <name> interrupt` first. Work instructions use `steer --file`, never slash-prefixed prose.
- Startup answers folder trust only for the assigned worktree. Other dialogs or unconfirmed turns exit 3: read the screen and inspect before another effect. Permission refusals remain refusals.

## pi

- Bootstrap sends `$skill:orchestrate-worker`, literal `$skill:<name>` tokens from bead design, bd prime/show and final `ulw`. Ordinary live steering carries no skill triggers or ulw.
- Startup can show idle at turn 0 before prompt submission; launch confirms a first turn rather than trusting that idle.
- Numbered choosers may show blocked or idle. Read with `orch agent <name> read`, answer authorized numbered options with `hc keys <name> <digit> enter`, confirm working and read the answered line. Other has no digit; an invalid digit followed by Enter selects the highlighted recommendation. For a custom answer interrupt and steer; never force through a permission decision.
- A blocked goal shows `Goal blocked (/goal resume)`; ordinary chat does not resume it. Inspect the goal and use the native keyed goal-resume action when authorized before steering; `orch agent <name> steer` is not a slash-command transport.
- `orch agent <name> new` handles the occasional Pi exit-on-new bug and revival. Confirm the replacement is active before `steer --new-context`.
- Pi ends its turn while a `bg_run` job runs: status idle/done with `◉ N bg tasks` on screen. That agent is mid-work (`orch agent <name> info` shows `bg=<N>`); wait for its `event=report` and never nudge it.
- During compaction status can say done; queued messages can be dropped. `orch agent <name> compact` confirms completion before steering. Inspect if uncertain.
- Pi handoff preloads the summary/request in a new editor without submitting; `orch agent <name> handoff --file <h.md>` handles the final submission.
- Pi can crash mid-turn with uncaughtException/AbortError. Inspect work already done before repeating instructions through steer.
- Peer argv is `["pi"]`; orchestrator prompts open `$skill:orchestrate-mode <flags>`, and every peer first prompt ends ulw. Task handoff handles this.
- Pi is any-family: `orch agent <name> model <model-id>` switches it to an explicit model; `orch reviewer start --model <model-id>` launches a Pi reviewer on a model outside the author family.

## claude

Use the plain review prompt, never bundled /code-review (it takes a target, not scope/spec instructions). `orch-context=orch:worker` restores the contract, current bead and latest steering after compaction.

- User-only skills such as axis-review require an opening /axis-review message, not the Skill tool. Reviewer startup handles design skill tokens; new-context steering must restore activation.
- New worktrees may need folder trust. Startup handles only the assigned folder; inspect any other dialog. Claude displays new as /clear; `orch agent <name> new` preserves the terminal identity.
- `orch agent <name> compact [--file <keep.md>]` preserves relevant context before follow-up.
- `orch agent <name> handoff --file <h.md>` performs the three-step handoff: request a document, take only its printed path (do not read it yourself), then new and instruct the worker to read it and continue.
- Peer argv is `["claude"]`; orchestrator prompts open `/orchestrate-mode <flags>`. Expect folder trust in untrusted folders.

## codex

No compaction hook (wf-494). Launch uses --no-daemon so commands run inside hc. Folder trust is recorded in ~/.codex/config.toml; remove the temporary review-worktree entry on cleanup. Never revive Codex. Inspect uncertain startup rather than assuming a trust dialog is completion.

## agy

Always Gemini, no compaction hook. Launch uses -i to remain interactive; resume is --conversation=<id>, retained in the resume label. A new folder can ask permission to read/edit/execute: trust only the assigned worktree and confirm working.

## copilot

Any-family, no compaction hook. Launch uses -i; resume uses --resume=<id> from the resume label. Read family with `orch agent <name> info` and switch through `orch agent <name> model <model-id>`; launch it as a reviewer with `orch reviewer start --model <model-id>` on a model outside the author family.
