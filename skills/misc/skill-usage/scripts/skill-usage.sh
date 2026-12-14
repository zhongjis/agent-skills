#!/usr/bin/env bash
# Count, per installed skill, the agent session logs on this host that loaded it.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: skill-usage.sh [--days N]

Counts, per installed skill, the session logs that loaded it (a SKILL.md read
or an explicit skill invocation), all-time and in the last N days (default 60,
by log modification time). Scans pi, Claude Code, Codex, Antigravity CLI (agy)
and Copilot CLI logs under $HOME.

Output: one line per harness (sessions scanned), then TSV rows
skill, last_N_days, all_time, per-harness counts, sorted least-used first.
EOF
}

days=60
while [ $# -gt 0 ]; do
  case $1 in
    --days)
      if [ $# -lt 2 ] || ! [[ $2 =~ ^[0-9]+$ ]]; then
        echo "skill-usage: --days needs a whole number" >&2
        exit 2
      fi
      days=$2
      shift 2
      ;;
    -h | --help) usage; exit 0 ;;
    *) echo "skill-usage: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done
command -v rg >/dev/null || { echo "skill-usage: rg (ripgrep) is required" >&2; exit 1; }

h=${SKILL_USAGE_HOME:-$HOME}
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
: >"$tmp/hits"
: >"$tmp/recent"
: >"$tmp/totals"

# Installed skills: every harness skill directory on this host.
for d in "$h/.pi/agent/skills" "$h/.claude/skills" "$h/.codex/skills" "$h/.agents/skills" \
  "$h/.gemini/antigravity-cli/skills" "$h/.copilot/skills"; do
  for s in "$d"/*/; do
    if [ -f "$s/SKILL.md" ]; then basename "$s"; fi
  done
done | sort -u >"$tmp/inventory"

# scan HARNESS ROOT GLOB REGEX...: record "harness<TAB>file<TAB>skill" for each
# load matched by a REGEX whose first group is the skill name.
scan() {
  local harness=$1 root=$2 glob=$3 regex status
  shift 3
  if [ ! -d "$root" ]; then
    printf '%s\tabsent\t\t%s\n' "$harness" "$root" >>"$tmp/totals"
    return 0
  fi
  find "$root" -type f -name "$glob" >"$tmp/files"
  find "$root" -type f -name "$glob" -mtime "-$days" >>"$tmp/recent"
  printf '%s\t%s\t%s\t%s\n' "$harness" "$(wc -l <"$tmp/files" | tr -d ' ')" \
    "$(find "$root" -type f -name "$glob" -mtime "-$days" | wc -l | tr -d ' ')" "$root" >>"$tmp/totals"
  for regex in "$@"; do
    status=0
    rg --no-config -uu -a -o --no-line-number --with-filename \
      --field-match-separator=$'\t' -g "$glob" -r '$1' -e "$regex" "$root" >"$tmp/out" || status=$?
    [ "$status" -le 1 ] || { echo "skill-usage: rg failed on $root" >&2; exit 1; }
    awk -v h="$harness" -F'\t' '{ print h "\t" $1 "\t" $2 }' "$tmp/out" >>"$tmp/hits"
  done
}

# Each pattern matches a real load, not the skill catalog a harness injects
# into its system prompt. Verified against real logs: pi, Copilot, agy. Written
# from documented or observed formats but not yet verified: Claude, Codex.
scan pi "$h/.pi/agent/sessions" '*.jsonl' \
  '"path":"[^"]*/skills/([A-Za-z0-9_.-]+)/SKILL\.md"' \
  '<skill name=\\"([A-Za-z0-9_.-]+)\\"'
scan claude "$h/.claude/projects" '*.jsonl' \
  '"name":"Skill","input":\{"skill":"([^"]+)"' \
  '"file_path":"[^"]*/skills/([A-Za-z0-9_.-]+)/SKILL\.md"' \
  '<command-name>/([A-Za-z0-9_.-]+)</command-name>'
scan codex "$h/.codex/sessions" '*.jsonl' \
  '"type":"function_call".*?/skills/([A-Za-z0-9_.-]+)/SKILL\.md' \
  '<skill>\\n<name>([A-Za-z0-9_.-]+)</name>'
# agy: conversations/*.db holds the injected catalog, so skip it. Loads are
# read_file calls or explicit invocations in each brain/<id> full transcript.
scan agy "$h/.gemini/antigravity-cli/brain" 'transcript_full.jsonl' \
  '"name":"read_file","args":\{"Path":"(?:\\")?[^"]*/skills/([A-Za-z0-9_.-]+)/SKILL\.md' \
  'skill file is:\\n[^"\\]*/skills/([A-Za-z0-9_.-]+)/SKILL\.md'
scan copilot "$h/.copilot/session-state" '*.jsonl' \
  '"type":"skill\.invoked","data":\{"name":"([A-Za-z0-9_.-]+)"'

echo "# sessions scanned (harness, all, last ${days}d, root)"
awk -F'\t' '{ print "# " $1 "\t" $2 "\t" $3 "\t" $4 }' "$tmp/totals"
printf 'skill\tlast_%sd\tall\tby_harness\n' "$days"
awk -F'\t' '
  FILENAME == ARGV[1] { inv[$1] = 1; next }
  FILENAME == ARGV[2] { recent[$1] = 1; next }
  ($3 in inv) && !(($2, $3) in seen) {
    seen[$2, $3] = 1
    all[$3]++
    per[$3, $1]++
    if ($2 in recent) rec[$3]++
  }
  END {
    split("pi claude codex agy copilot", hs, " ")
    for (s in inv) {
      by = ""
      for (i = 1; i <= 5; i++) if ((s, hs[i]) in per) by = by (by == "" ? "" : " ") hs[i] "=" per[s, hs[i]]
      printf "%s\t%d\t%d\t%s\n", s, rec[s], all[s], by
    }
  }
' "$tmp/inventory" "$tmp/recent" "$tmp/hits" | sort -t $'\t' -k2,2n -k3,3n -k1,1
