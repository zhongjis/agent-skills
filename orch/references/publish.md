# Publish and repair

**Entry:** Authorized publication.

1. Push the authorized head. For push-only report `pushed`; otherwise open non-draft PRs against the recorded target with ticket links, checks and listed gaps. Report each via `orch agent report --kind pr-opened --head <full-sha> --pr <url> --file <evidence>` before gating. Add `--replaces <old-url>` for replacements.
2. Supervised workers never land. Without a plan yield. With one, watch CI, resolve conflicts and comments, verify repairs and update threads. Once bot rounds end, if any, request one local review of a changed head, beyond the plan's `rounds`.
3. Verify tip or open PR; `pr-ready` and later verify checks, approvals, threads and conflicts. Without CI, after the full suite passes at each PR’s full `--head`, add `--full-pass` to `pr-opened` or `done`. No gate or readiness event.
4. For dispatch `merged` or `released`, audit claims. Per reported PR run `orch task log <task> --event ready --field pr=<url> --field target=<branch> --field head=<full-sha>`. For recorded no-CI add `--field full=pass` after the full suite passes there. Pass `orch task gate <task> --pr <url>`. Without bot activity, wait until the gate’s retry time; hold for unknown starts or active reviews. For skipped or timed-out reviews report `question` for the lead’s fallback. Follow project gates, gated method and `gh pr merge --match-head-commit <sha>`; never bypass protection.
5. Report `done` at the exact head with `--pr <url>` for PRs and nonempty `--file` merge evidence when landing. For dispatch `released`, perform and verify release at the merge commit first; include single-line `--release <evidence>`.
