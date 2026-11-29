# Run on a host

How a caller starts, messages and records reviewers itself when no calling skill does. Inside an orchestrator session, `orchestrate-mode`'s local review owns this instead.

- **Who:** skip these steps, and use your harness or ask the caller, when `orchestrate-host`'s `scripts/detect-host.sh` refuses, when `bd ping` fails, or when you are a dispatched `w-` or `r-` agent (the standing contract forbids starting agents).
- **Workspace:** reviewers never read a checkout you are editing, and `start-worker.sh` refuses one where a non-reviewer works. Pin the target in a detached worktree (`git worktree add --detach <path> <commit>`). For a plan or uncommitted work, commit the pinned snapshot there with `--no-verify`; the commit has no branch and is never pushed. The report's head then names the version reviewed.
- **Per reviewer:** pick per Pick reviewers, reading an agent's family with `orchestrate-host`'s `scripts/model-family.sh <terminal>`; name it `r-<kind>-<session>-<n>`, with `<n>` the next number unused by your review beads; create a review bead with the brief in its design (`$skill:axis-review` for code) and `session=<your terminal>` metadata; claim it for that name; then `scripts/start-worker.sh <name> <workspace> <bead> --kind <kind>`. Switch an `any` kind's model per `orchestrate-host`'s agent quirks.
- **Collect:** watch with `scripts/watch-agent.sh`. A round is done only on a `kind=done` report from the reviewer at the round's head; read the findings from the bead's notes.
- **Next round:** commit the new version on top, close the old review bead as its claimant, create and claim the next one, then `scripts/send-reinstruction.sh <name> <workspace> <new bead> <text> --last-reviewed <previous head>`. A session that cannot resume gets a fresh reviewer.
- **End:** close each review bead as its claimant, stop each reviewer with `hc kill` and `hc rm`, and remove the detached worktree.
