#!/usr/bin/env bash
set -euo pipefail

checker="$(dirname "$0")/instruction-budget.sh"
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT

# A missing file does not hide a later over-budget, unterminated row.
printf 'one two\n' > "$root/large.md"
printf '5 missing.md\n1 large.md' > "$root/table"
status=0
output=$(bash "$checker" "$root" "$root/table" 2>&1) || status=$?
if [[ $status != 1 || $output != $'missing.md: instruction file not found\nlarge.md: 2 words exceeds limit 1' ]]; then
  printf 'Expected both budget failures (exit 1); got exit %s:\n%s\n' "$status" "$output" >&2
  exit 1
fi
