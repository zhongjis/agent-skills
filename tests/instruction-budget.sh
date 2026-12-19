#!/usr/bin/env bash
set -euo pipefail

root=${1:-.}
status=0
while read -r limit file || [[ -n $limit ]]; do
  [[ -n $limit ]] || continue
  if [[ ! $limit =~ ^[1-9][0-9]*$ || -z $file ]]; then
    printf 'Invalid instruction budget: %s %s\n' "$limit" "$file" >&2
    exit 2
  fi
  if [[ ! -f $root/$file ]]; then
    printf '%s: instruction file not found\n' "$file" >&2
    status=1
    continue
  fi
  words=$(LC_ALL=C wc -w < "$root/$file")
  if ((words > limit)); then
    printf '%s: %d words exceeds limit %d\n' "$file" "$words" "$limit" >&2
    status=1
  fi
done < "${2:-$root/tests/instruction-budgets.txt}"
exit "$status"
