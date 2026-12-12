---
name: land-env-change
description: Land accepted changes to the personal environment repos (agent-skills, nix-config-private, pi-config, nix-config) by pushing main, bumping nix-config's flake inputs and switching. Use once the user has accepted landing.
---

# Land env change

The environment repos live under `~/personal/` and land straight to `main`, with no PR. This skill only applies the changes. The caller owns review, checks, and the user's go to land.

## Steps

1. For each changed repo among `agent-skills`, `nix-config-private` and `pi-config`:
   1. Commit only the changes being landed, with a conventional message naming what they do. Leave other uncommitted work unstaged; stage hunks when a file mixes both.
   2. Push `main`.
   3. When `nix-config/flake.nix` names the repo as an input, run `nix flake update <input>` in `nix-config`.
2. In `nix-config`, commit its own landed changes together with `flake.lock`, then push `main`. Skip this step and step 3 when `nix-config` has nothing to commit.
3. Apply it with the switch command `nix-config`'s `AGENTS.md` names for its changed paths and for the modules that consume each bumped input.
4. When the landed `nix-config` changes alter pi package sources (`modules/home-manager/features/ai-tools/pi/packages.nix`), run `~/.nix-profile/bin/pi update --extensions` after the switch. Call that binary directly, because the Herdr agent shim earlier on `PATH` treats `pi` subcommands as prompts.

A failed push, lock update, switch or package update stops the run: report the failing command and its output, and leave already pushed commits in place.

## Done

Every changed repo is pushed, `nix-config`'s `flake.lock` pins the pushed commits, and any switch and package update exited 0. Report each commit SHA, each bumped input, the switch result, and the packages `pi update` changed.
