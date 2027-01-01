# Publish and repair

**Entry:** Authorized publication. For a separately authorized history-rewriting push pinned to main use `git-master`'s pinned push script and any build gate, unless `land-pr-change` calls for stable atomic updates.

1. Push the authorized head. For push-only report `pushed`; otherwise open non-draft PRs against the recorded target with ticket links, checks and listed gaps. Report each via `orch agent report --kind pr-opened --head <full-sha> --pr <url> --file <evidence>` before gating. Add `--replaces <old-url>` for replacements.
2. Without a plan, yield at each milestone. With a plan, report `done` at the User’s limit. For push only, verify the remote tip. For open PR only, verify the target and head. Do not wait for later steps.
3. Otherwise watch CI, resolve conflicts and comments and verify repairs. Follow the same review policy after push. Without CI, after the full suite passes at the PR head, include `--full-pass`. Report `done` with the full head, PR URL and evidence. The lead audits, records readiness and runs the gate. Never merge or release.
