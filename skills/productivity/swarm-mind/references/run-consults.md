# Run consults

Use this loop for an [open question](consult.md). Read `orch --skill` for the command map and agent quirks. A consult needs no epic or bead, even in an active orchestrator session.

1. **Start.** Draft the question, criteria and return shape in a brief file. Choose a harness and a model outside your family with `orch agent status self` and `orch agent models --harness <harness>` (see [Pick on orch](run-reviews.md#pick-on-orch)), then run `orch agent start council --file <path|-> --harness <harness> --model <id> [--not <family>] [--target <commit-ish>]`. Keep the returned name, answer path and pinned head. The council sees only committed work at that commit (`HEAD` by default); name relevant paths in the brief to narrow scope. `orch` refuses a model of your family (`same_family`); if it cannot establish your family, supply `--not`. If start refuses the host, use the [harness fallback](../SKILL.md#pick-reviewers). Exit 3: inspect with `orch agent ls --role council` and `orch agent status <name>` or `orch agent screen <name>`. Exit 4 means wait for a slot; exit 7 means the chosen program is not installed, not that the host was refused.
2. **Wait and read.** Run `orch agent watch <name> [--timeout <duration>]`. On exit 0, run `orch agent result <name>` to read the answer. On exit 1 (idle without an answer, blocked on a dialog, or gone), inspect with `orch agent screen <name>`. Exit 6 means still working: wait again, not a failed consult.
3. **Ask a follow-up.** Once the current answer is ready, run `orch agent send <name> --file <path|->`; it keeps the council's context and prints a new answer path. Wait and read as before.
4. **Close.** When done, run `orch agent close <name>`. It stops the council, closes its browser namespace and removes its checkout. The answer files remain available.

**After compaction:** Use `orch agent ls --role council` to recover your councils' names, status, pinned commits and latest answer paths before resuming.
