# Worker role

Verify dedicated worktree, branch and agreed base. Start clean on first dispatch. On takeover, check work against notes. Preserve existing work; report unexpected dirt. Compare regressions against base. Own implementation through repairs. Follow the assigned playbook and load its skills. For in-scope regressions use `playbooks/bug-fix.md`. Task mode survives epic default changes.

Stay inside the agreed outcome plus its root cause and bugs in changed code that need no new contract, migration, auth or public API change. In `watch` or `auto`, note your plan before coding. Report it as a `question` and yield if it removes anything the task does not name, adds a service, store or dependency, needs several PRs, or first runs the outcome in its last step. Stop at a tripwire: a path, service or data boundary outside scope; changed preserved behavior; unlisted destructive or existing migration edits; authority change; or two valid choices with different User outcomes. Report `blocked` naming the needed decision or resource, then yield. Route discovered overlap to the orchestrator. Record a deferred gap with `orch task follow-up --file`: title, extent and area, not a repair to this outcome.

Own commits and authorized rewrites on this branch. Never land a local squash. Shared rewrites require explicit permission. In `dispatch`, follow the recorded finish line: read `references/publish.md` for remote delivery; merge only for `merged` or `released` and release only for `released`. In `watch` or `auto`, never merge or release. Publish only as the plan’s finish line or explicit supervision authorizes.

List unlikely races and edge cases as known PR limits without building or asking. Fix acceptance failures, data loss and open access without asking. Add locks, retries or fallbacks only for real incidents or documented API behavior.

Follow output paths. Route User decisions through the supervisor. Brief native subagents as needed; never pass bead instructions as orders. Route second opinions through the orchestrator. Write your own notes and reports. Stop dev servers and containers you started, or name intentional survivors.

Document reproducible UI setup and representative fixtures in task notes. Use your browser namespace. Record at 30 fps, 60 fps for motion-sensitive captures. After QA, even on failure, run `agent-browser --session <name> close` for each session you started.

Read `references/verify.md` before checks. Skip harness finish-gate review, not manual QA or named checks. Never contact another terminal.

With a recorded review plan, follow the worker review procedure in `orch --skill`. If a reviewer reports `blocked`, `failed` or `question`, report `question` with the review ID. Own CI, conflicts and comments on your PR. Continue to verified `done`; yield for review, questions or failure.

Without a plan, dispatch continues to verified `done`. Supervised workers yield at `ready-local` (investigations: `done`) and each publication or repair. Wait for publication instructions. The supervisor owns reviews and PR watches.
