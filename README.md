# agent-skills

Canonical, public-safe agent skills for Nix and non-Nix consumers.

## Layout

Authored and adapted skills live in root `skills/`; vendored common skills remain in `.agents/skills/`. Relative `.agents/skills/` symlinks project centrally excluded authored skills to local agents. Harness-specific physical skills use their agent folders. `skill-harnesses.nix` logically routes sparse root exceptions.

[`skills/productivity/orchestrate-worker`](skills/productivity/orchestrate-worker/SKILL.md) holds the role contracts delivered by `orch agent context` to dispatched workers and reviewers; it is not in the skill catalog. The `orch --skill` guide documents commands and agent-specific behavior on Herdr. `orchestrate-mode` turns delivery on or off for a terminal's session epic (`orch epic start` / `orch epic stop`); `swarm-mind` runs second opinions through `orch`: reviews join that epic or create a review-only epic, and open questions use bead-free consults (`orch agent start council`). [docs/orchestration.md](docs/orchestration.md) describes the whole flow.

| Folder | Role | Skills |
| --- | --- | ---: |
| `skills/` | Authored/adapted (logical common unless routed) | 29 |
| `.agents/skills/` | Vendored common plus project-local projections | 60 + 2 links |
| `.claude/skills/` | Physical Claude Code | 0 |
| `.pi/skills/` | Physical Pi | 0 |

Profile membership lives in `profiles.nix` at the repo root. Skills not listed there are `general`.
Global selection exclusions live in `skill-selection.nix`; excluded authored skills remain available only through project-local projections.

| Profile | Skills |
| --- | --- |
| `personal` | linear, lark-base, lark-doc, lark-drive, lark-shared, lark-wiki |
| `work` | splunk |

The source contains 86 unique leaves; `lib.skillsFor` exposes 82 for `personal` and 77 for `work`. Thirty-five root skills are logical common, and `find-skills`, `skill-maintainer`, and `flue-framework` are centrally excluded. Only `find-skills` and `skill-maintainer` are projected locally.

Keep private, work-internal, secret, host, and credential material outside this public repository.

## Skills CLI

Use the installed `skills` binary first. Use literal `npx skills` when the binary is unavailable.

List every discoverable skill:

```sh
skills add . --list
npx skills add . --list
```

Initialize a new authored leaf, then move it into root `skills/` (add a sparse `skill-harnesses.nix` route only when harness-specific):

```sh
skills init skill-name
npx skills init skill-name
```

Non-Nix users choose skills explicitly. `--agent` selects the destination harness; it does not select a profile.

Personal example (Pi):

```sh
skills add zhongjis/agent-skills --skill caveman --agent pi --copy -y
npx skills add zhongjis/agent-skills --skill caveman --agent pi --copy -y
```

Work Claude Code example:

```sh
skills add zhongjis/agent-skills --skill caveman --skill splunk --agent claude-code --copy -y
npx skills add zhongjis/agent-skills --skill caveman --skill splunk --agent claude-code --copy -y
```

Work Pi example:

```sh
skills add zhongjis/agent-skills --skill caveman --skill splunk --skill pi-session-logs --agent pi --copy -y
npx skills add zhongjis/agent-skills --skill caveman --skill splunk --skill pi-session-logs --agent pi --copy -y
```

Notes:
- `codex` and `opencode`: `skills add` should write to `.codex/skills/` and `.opencode/skills/`; if the CLI does not auto-create those folders, move the installed dir manually after `add`.
- `omp`: hand-managed; copy skill dirs directly into `.omp/skills/`.
- **Never** use `--agent '*'` — symlink fan-out pollutes harness folders.

Use explicit `--skill` names for profile selection. `--all` installs personal and work leaves together.

## Skill packs with Nix

Run a bootstrap pack from the target project directory. Omitting `--agent` installs to the shared `.agents/skills/` directory; pass `--agent` for a harness-specific destination:

```sh
nix run github:zhongjis/agent-skills#packs -- typescript
nix run github:zhongjis/agent-skills#packs -- vercel
nix run github:zhongjis/agent-skills -- typescript
nix run github:zhongjis/agent-skills#packs -- typescript --agent pi
```

The app performs noninteractive copied installs (`--copy -y`). Without an override it invokes Skills CLI with `--agent universal`; explicit targets such as `--agent pi` remain unchanged. It resolves each pack's ordered `dependsOn` list before the pack, validates the full dependency closure before installation, deduplicates packs and exact source/name tuples, rejects cycles, missing dependencies, and one skill name from different sources, then groups ordered skills into one Skills CLI call per source. Manifest sources must be full HTTPS URLs. Skills CLI exclusively owns `skills-lock.json`. Packs are bootstrap-only: they do not prune existing skills and remain separate from `profiles.nix`.

Pack membership:

- `typescript`: `biome` from `https://github.com/bobmatnyc/claude-mpm-skills`; `pnpm` and `vitest` from `https://github.com/antfu/skills`; `turborepo` from `https://github.com/vercel/turborepo`.
- `typescript-vite-react`: `react-best-practices` from `https://github.com/0xBigBoss/claude-code`, after `typescript`.
- `vercel`: `deploy-to-vercel`, `vercel-react-best-practices`, `vercel-composition-patterns`, and `vercel-optimize` from `https://github.com/vercel-labs/agent-skills`, after `typescript`.

## Nix selection

The flake exports a pure `lib.skillsFor` function. It returns `{ skill-name = skill-directory-path; }`; it does not install Home Manager configuration. Names in `skill-selection.nix.exclude` are removed from every result.

```nix
inputs.agent-skills.url = "github:zhongjis/agent-skills";
```

Common personal skills:

```nix
programs.codex.skills = inputs.agent-skills.lib.skillsFor {
  profile = "personal";
};
```

Claude Code work skills, including Claude-specific overrides:

```nix
programs.claude-code.skills = inputs.agent-skills.lib.skillsFor {
  profile = "work";
  harness = "claude-code";
};
```

Pi work skills:

```nix
programs.pi.skills = inputs.agent-skills.lib.skillsFor {
  profile = "work";
  harness = "pi";
};
```

`profile` must be `"personal"` or `"work"`. Omit `harness` for common skills. Supported harness values are `"agy"`, `"claude-code"`, `"codex"`, `"factory"`, `"omp"`, `"opencode"`, and `"pi"`. Harness leaves override common leaves with the same name.

## Maintenance

Preserve each skill directory and its instructional content, including scripts, references, licenses, and assets. Only repository-owned provenance metadata may differ; reject unsuitable sources rather than rewriting them.

Run:

```sh
nix flake check path:.
nix eval --file tests/selector.nix
bash tests/packs.sh
bash tests/check-updates.sh
```

Check for upstream updates (read-only; needs network):

```sh
./check-updates.sh
./check-updates.sh caveman --diff
```

Each skill in `skills-lock.json` is fetched into a temp project and compared with `.agents/skills/<name>`, printing `current`, `outdated`, or `failed`. Exit 0 means all current; 1 means any outdated or failed; 2 means usage error. Nothing in the repo is modified; refresh an outdated skill with the scoped `skills add ...` command the script prints.

Flake-consumer realization check (verifies dot-dirs survive the Nix store copy):

```sh
nix eval --impure --expr '(builtins.getFlake (toString ./.)).lib.skillsFor { profile = "personal"; harness = "pi"; }'
```
