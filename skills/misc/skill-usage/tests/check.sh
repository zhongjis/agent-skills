#!/usr/bin/env bash
# Offline check: synthetic logs for every harness, including catalog decoys
# that must not count as loads.
set -euo pipefail
script="$(dirname -- "${BASH_SOURCE[0]}")/../scripts/skill-usage.sh"
h=$(mktemp -d)
trap 'rm -rf -- "$h"' EXIT

for s in alpha beta gamma delta; do
  mkdir -p "$h/.pi/agent/skills/$s"
  echo "---" >"$h/.pi/agent/skills/$s/SKILL.md"
done
mkdir -p "$h/.pi/agent/sessions/p" "$h/.claude/projects/p" "$h/.codex/sessions/2026/01/01" \
  "$h/.gemini/antigravity-cli/conversations" "$h/.gemini/antigravity-cli/brain/b1/.system_generated/logs" \
  "$h/.copilot/session-state/s"

cat >"$h/.pi/agent/sessions/p/s.jsonl" <<'EOF'
{"type":"message","message":{"role":"system","content":"<location>/h/.pi/agent/skills/beta/SKILL.md</location>"}}
{"type":"message","message":{"content":[{"type":"toolCall","name":"read","arguments":{"path":"/h/.pi/agent/skills/alpha/SKILL.md"}}]}}
{"type":"message","message":{"role":"user","content":"<skill name=\"gamma\" location=\"/h/x\">"}}
EOF
cat >"$h/.claude/projects/p/s.jsonl" <<'EOF'
{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"Skill","input":{"skill":"beta"}}]}}
{"type":"user","message":{"content":"<command-name>/clear</command-name>"}}
EOF
cat >"$h/.codex/sessions/2026/01/01/rollout-1.jsonl" <<'EOF'
{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"- delta: d (file: /h/.codex/skills/delta/SKILL.md)"}]}}
{"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"cat /h/.codex/skills/gamma/SKILL.md\"}"}}
EOF
printf 'bin\0/h/.gemini/antigravity-cli/skills/delta/SKILL.md\0' >"$h/.gemini/antigravity-cli/conversations/c1.db"
cat >"$h/.gemini/antigravity-cli/brain/b1/.system_generated/logs/transcript_full.jsonl" <<'EOF'
{"tool_calls":[{"name":"read_file","args":{"Path":"\"/h/.gemini/antigravity-cli/skills/alpha/SKILL.md\""}}]}
EOF
touch -t 202001010000 "$h/.gemini/antigravity-cli/brain/b1/.system_generated/logs/transcript_full.jsonl"
echo '{"type":"skill.invoked","data":{"name":"alpha","path":"x"}}' >"$h/.copilot/session-state/s/events.jsonl"

out=$(SKILL_USAGE_HOME=$h bash "$script" --days 30)
rows=$(printf '%s\n' "$out" | sed -n '/^skill\t/,$p')
want=$(printf 'skill\tlast_30d\tall\tby_harness\ndelta\t0\t0\t\nbeta\t1\t1\tclaude=1\ngamma\t2\t2\tpi=1 codex=1\nalpha\t2\t3\tpi=1 agy=1 copilot=1')
if [ "$rows" != "$want" ]; then
  printf 'FAIL rows\n--- got\n%s\n--- want\n%s\n' "$rows" "$want"
  exit 1
fi
printf '%s\n' "$out" | grep -q $'^# agy\t1\t0\t' || { echo "FAIL agy totals"; printf '%s\n' "$out"; exit 1; }

status=0
bash "$script" --days x >/dev/null 2>&1 || status=$?
[ "$status" = 2 ] || { echo "FAIL --days x exit $status"; exit 1; }
echo "skill-usage: ok"
