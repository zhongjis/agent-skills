#!/usr/bin/env bash
# Checks skill tree layout and vendored provenance. Usage: tests/repo-layout.sh [repo-root]
set -euo pipefail
root=${1:-$(cd "$(dirname "$0")/.." && pwd)}
cd "$root"
fail=0
bad() { echo "repo-layout: $*" >&2; fail=1; }

while IFS= read -r skill; do
  bad "$skill: put each skill at skills/<category>/<name>/SKILL.md"
done < <(find skills -name SKILL.md -not -path '*/evals/*' | awk -F/ 'NF != 4')

while IFS= read -r doc; do
  bad "$doc: skills ship without AGENTS.md or CLAUDE.md; put authoring rules in skills/AGENTS.md or the skill's SKILL.md"
done < <(find skills -mindepth 3 \( -name AGENTS.md -o -name CLAUDE.md \) -not -path '*/evals/*')

while IFS= read -r dir; do
  case $dir in
    skills/productivity/orchestrate-mode/playbooks | skills/productivity/orchestrate-worker/playbooks) ;;
    *) bad "$dir: only orchestrate-mode and orchestrate-worker use playbooks/; link branch material from references/ with a read condition" ;;
  esac
done < <(find skills -mindepth 3 -maxdepth 3 -type d -name playbooks)

if grep -rqw programming skills/engineering/tdd; then
  bad "skills/engineering/tdd: do not reference the programming skill; tdd owns only test-first sequencing"
fi

lock=$(jq -r '.skills | keys[]' skills-lock.json | sort)
vendored=$(find .agents/skills -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort)
authored=$(find skills -mindepth 3 -maxdepth 3 -name SKILL.md -printf '%h\n' | xargs -n1 basename | sort)
while IFS= read -r name; do
  [ -n "$name" ] && bad ".agents/skills/$name: vendored directory has no skills-lock.json entry; add it with the scoped Skills CLI or move it under skills/<category>/"
done < <(comm -13 <(echo "$lock") <(echo "$vendored"))
while IFS= read -r name; do
  [ -n "$name" ] && bad "skills-lock.json: $name has no .agents/skills/$name directory; remove the orphan entry"
done < <(comm -23 <(echo "$lock") <(echo "$vendored"))
while IFS= read -r name; do
  [ -n "$name" ] && bad "skills/*/$name: authored leaf has a skills-lock.json entry; remove the entry or vendor it under .agents/skills/"
done < <(comm -12 <(echo "$lock") <(echo "$authored"))

exit $fail
