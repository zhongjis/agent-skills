# packs

## Purpose

- Declarative bootstrap catalogs installed through the root `packs.sh` runner and Nix app.

## Ownership

- `typescript.json` — TypeScript tooling and best-practice skills.
- `typescript-vite-react.json` — React best practices layered on the TypeScript pack.
- `vercel.json` — Vercel deployment and React best-practice skills layered on the TypeScript pack.

## Local Contracts

- Packs bootstrap copied skills only. They never prune existing skills and stay orthogonal to `profiles.nix` selection.
- Root `packs.sh` (flake `#packs`, default app) resolves, validates and installs manifests; `tests/packs.sh` pins its manifest schema, ordering, rejection and `skills-lock.json` ownership rules.

## Work Guidance

- Verify each source/name pairing against source discovery with `skills add SOURCE --list` before adding or changing catalog entries.
- Keep catalogs explicit; do not use wildcard or hosted pack expansion.

## Verification

- `bash tests/packs.sh`
- `nix run path:.#packs -- --help`

## Child DOX Index

- No child AGENTS.md files.
