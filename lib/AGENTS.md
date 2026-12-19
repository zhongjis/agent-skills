# lib

## Purpose

- Pure Nix skill-selection API exported by `flake.nix` as `lib = import ./lib`: `lib.skillsFor { profile, harness? }` returns `{ skill-name = skill-directory-path; }` and installs nothing.

## Ownership

- `default.nix` — discovery, root exclusion, profile splitting, `skillsFor` entry point.
- `exclude-skills.nix` — root-only global exclusion.
- `assemble-skills.nix` — sparse root routing and layer collision rejection.
- `select-skills.nix` — argument validation, profile/harness grouping, merge, and duplicate detection.

## Local Contracts

- Adding a harness: new entry in `agentFolders`, split bindings, three group keys in `groups`, matching route in `select-skills.nix`.

## Verification

- `nix eval --file tests/selector.nix` and `nix flake check path:.`. Full suite: see `tests/AGENTS.md`.

## Child DOX Index

- No child AGENTS.md files. Root owns files above `lib/`.
