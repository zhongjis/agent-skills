# Contributing

## Development environment

The repository ships a Nix dev shell, loaded through [direnv](https://direnv.net/). `.envrc` follows the [nix-direnv flake template](https://github.com/nix-community/nix-direnv/tree/master/templates/flake): it sources a pinned nix-direnv when none is installed, then runs `use flake`. Install direnv, then run:

```sh
direnv allow
```

The shell provides `bun`, `git`, `gh`, `jq`, `python3`, and a dev-mode `orch`. Without direnv, run `nix develop` and export `ORCH_DEV_ROOT` to the checkout root yourself.

For Beads commands, put the host's `bd` on `PATH` before entering the shell. Its version must support the shared database schema.

## `orch` dev mode

Inside the dev shell, `orch` runs this checkout's TypeScript source (`orch/src/cli.ts`) through Bun instead of the installed binary:

- Skills resolve from the working tree (`skills/productivity/orchestrate-mode`, `skills/productivity/swarm-mind`, `orch/{contracts,playbooks,references}`, and `axis-review/scripts/review-diff.sh`), so local skill edits apply immediately.
- `ORCH_DEV_ROOT` is the directory holding the loaded `.envrc`. Each worktree, including worker and reviewer worktrees that `orch` prepares, runs its own source.
- The first run in a checkout without `orch/node_modules` runs `bun install --frozen-lockfile`.
- Dev and installed `orch` share state under `$HOME/.local/state/orch`, so they see the same sessions and locks. Do not run a dev build with a changed state format against live sessions.
- Dev mode skips the compiled binary. Verify the shipped binary with `nix build path:.#orch` and `nix flake check path:.`.

## Verification

- Repository checks: the Maintenance section of [README.md](README.md).
- `orch` checks and test tiers: the Verification section of [orch/AGENTS.md](orch/AGENTS.md).

Contribution rules for agents and humans live in the `AGENTS.md` hierarchy, starting at [AGENTS.md](AGENTS.md).
