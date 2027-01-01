# Local land

**Entry:** Only the lead may squash, only in manual mode and only when the stored User words request it. Never push. Keep the worker idle. Review only on User request. Always [audit claims](review-before-delivery.md#claims-audit). Set `report` to the audited report ID (planned: `done`).

Run `orch task gate "$task" --local --json`. Pin audited worker head `H` and target tip `T`. If the target moved, have the worker merge it and rerun tests. For requested reviews apply [review policy](review-policy.md) to unseen changes, renew the report and claims, then gate again.

Use the owning session. Set `source` to the clean checkout on the agreed `target`, not the `worker_branch` checkout. Exclude other writers and Git operations. Set `message`. Leave hooks enabled. Never switch branches or stash. Run as one block:

```bash
(
  set -eu
  export GIT_GRAFT_FILE=/dev/null GIT_NO_REPLACE_OBJECTS=1
  gate=$(orch task gate "$task" --local --json)
  jq -e --arg h "$H" --arg t "$T" --arg b "$target" '
    .verdict == "ok" and .mode == "manual" and .target == $b and
    .source_branch == $b and .head_sha == $h and .branch_tip == $h and
    .target_tip == $t' <<<"$gate" >/dev/null
  test "$(git -C "$source" symbolic-ref HEAD)" = "refs/heads/$target"
  status=$(git -C "$source" status --porcelain=v1 --untracked-files=all --ignore-submodules=none)
  test -z "$status"
  test "$(git -C "$source" show-ref --verify --hash "refs/heads/$target")" = "$T"
  test "$(git -C "$source" show-ref --verify --hash "refs/heads/$worker_branch")" = "$H"
  tree=$(git -C "$source" --no-replace-objects merge-tree --write-tree "$T" "$H")
  test "$tree" = "$(git -C "$source" --no-replace-objects rev-parse "$H^{tree}")"
  test "$tree" != "$(git -C "$source" --no-replace-objects rev-parse "$T^{tree}")"
  git -C "$source" --no-replace-objects merge --squash --no-autostash --no-overwrite-ignore "$H"
  test "$(git -C "$source" write-tree)" = "$tree"
  git -C "$source" --no-replace-objects commit -m "$message"
  git -C "$source" rev-parse --verify HEAD
)
```

4. Hold on conflict, empty squash, hook rejection or unexpected state. Do not reset or retry blindly. After committing, use the resulting full OID `S`. Verify its sole parent and exact nonempty tree before logging. If logging fails, reconcile the existing commit rather than squashing again.

```bash
(
  set -eu
  export GIT_GRAFT_FILE=/dev/null
  test "$(git -C "$source" --no-replace-objects rev-list --parents -n 1 "$S")" = "$S $T"
  tree=$(git -C "$source" --no-replace-objects rev-parse "$H^{tree}")
  test "$tree" != "$(git -C "$source" --no-replace-objects rev-parse "$T^{tree}")"
  test "$(git -C "$source" --no-replace-objects rev-parse "$S^{tree}")" = "$tree"
)
```

Log only after those checks pass.

```bash
orch task log "$task" --event landed --field "report=$report" --field "target=$target" --field "head=$H" --field "parent=$T" --field "sha=$S"
```

**Stop:** Route the recorded `landed` event to [Settle](settle.md). Otherwise preserve the hold.
