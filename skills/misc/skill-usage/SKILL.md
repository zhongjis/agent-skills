---
name: skill-usage
description: Count which installed skills this host's agent sessions actually loaded, to find unused ones.
disable-model-invocation: true
---

# Skill usage

Report which installed skills the agent sessions on this host loaded, so the user can prune unused ones. Invocation: `/skill-usage [--days N]` (default 60).

## Steps

1. Run `bash <this skill's directory>/scripts/skill-usage.sh --days N`. Requirements: Bash and `rg`. It reads the skill directories and session logs of pi, Claude Code, Codex, Antigravity CLI (agy) and Copilot CLI under `$HOME`; a harness with no log directory prints `absent`.
2. Check each harness before trusting its rows. A count is a session log holding a real load: a `SKILL.md` read or an explicit skill invocation. The script matches pi and Copilot against verified log formats; its Claude Code, Codex and agy patterns are unverified. For each harness with sessions, open one recent log through its `*-session-logs` skill when one exists, otherwise with `rg`, and confirm two cases:
   - A known skill load is counted. A harness with sessions but no hits usually means the pattern misses that format.
   - The skill catalog the harness injects into every session is not counted. Most skills scoring close to that harness's session total means the pattern is matching the catalog.
   If either check fails, fix that harness's regex in `scripts/skill-usage.sh`, add the real line shape to `tests/check.sh`, and rerun both.
3. Report to the user, least-used first:
   - **Never loaded**: `all` is 0.
   - **Stale**: `all` is above 0 and the last-N-days count is 0.
   - Then the verified state of each harness's pattern, and the sessions scanned per harness.
   Hand back the raw TSV too, so the user can merge it with runs from other hosts. A skill unused here may be used on another host or profile, so recommend removal only from merged results.

## Limits

- Counts sessions, not invocations; subagent sessions count as their own sessions.
- Recency is the log file's modification time.
- Only skills installed on this host get a row. agy conversation files that are compressed or encrypted cannot be searched.
