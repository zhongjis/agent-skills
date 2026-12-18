# Solo repair

**Entry:** Authorized to repair the PR you own. Use [Observe](observe.md) for timing and check triage.

1. Consider feedback and checks newer than the latest push only. Verify bot findings against source. Fix real in-scope issues and CI failures; keep the diff proportional. Decline unneeded tests, guards, compatibility or optimizations with reasons and follow-ups. Use `writing-clearly-and-concisely` for comments. Reply and resolve handled threads; upload useful visual evidence when possible.
2. After an authorized repair push, request `@codex review` once if Codex is in use. Wait for checks and reviews at the new head. Never push a repair to a merged PR.
3. If base movement makes the branch behind or dirty, inspect overlapping changes. Rebase as authorized and wait for a fresh green run. If another PR makes this one obsolete, stop the watch, report it and ask before closure unless closure was authorized.
4. Merge only on explicit request. Fetch and recheck immediately before merging. Hold if behind or dirty, if base commits since the last green run touch this PR's files, or if default-branch release or deploy work is in progress or queued. Wait for the release or retest after updating, then recheck.

**Stop:** Verified ready or merged at the pinned head, or reported an actionable blocker. A successful watch is not merge authority.
