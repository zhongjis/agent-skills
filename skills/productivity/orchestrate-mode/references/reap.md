# Reap

`orch task settle` runs the cleanup; stopping a terminal alone leaves browsers and daemons.

- **What settle cleans:** it closes the task's open review beads and their reviewers, then runs `orch worker reap <task> --full <branch>` after `--result succeeded` (terminal, worktree, local and remote branches, sibling branches of split PRs; a remote branch the host already deleted counts as deleted), or `--keep-agent` for any other result (browsers, dev servers and Compose stop; terminal and worktree stay as evidence, and only a confirmed non-Codex agent gets `hibernate=ok`).
- **Cleanup pending:** a guard refusal (unpushed or unmerged commits, a changed remote tip, a reviewer serving a newer round) leaves the settlement in place and prints `cleanup pending` with the rerun command. Inspect the named guard, resolve it, then rerun `orch task settle <task> --result <result>`; it skips verified steps. List every retained branch or worktree in Risks.
- **By hand:** `orch worker reap <task> --keep-agent|--full <branch> [--keep-remote | --ported <checkout>]` and `orch reviewer close <review>` stay available for a retry, non-merge evidence (`--keep-remote`) or an actual port destination (`--ported`). A reviewer's detached worktree is separate from the worker checkout.
- Commands record their own reaping. On refusal or uncertain effects inspect, preserve PR/worktree/evidence and report the blocker; never bypass guards by hand: no `bd close --force`, reassignment, `git worktree remove` or `git branch -D` in place of `orch task settle` or `orch worker reap`.
