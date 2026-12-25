# Local land

**Entry:** Set `report` to the audited report ID (planned: `done`). [Review before delivery](review-before-delivery.md) supplies the review rounds and claims audit, without a PR draft, publication release or bot fallback. A supervised local squash has completed review and cleared claims at worker head `H` for the agreed target. Keep the worker idle. This path never pushes.

1. Run `orch task gate "$task" --json`. Require `head_sha` and `branch_tip` to equal the full reviewed `H`, `source_branch` and `target` both equal to the agreed landing branch (never the worker branch), `source_clean` to be true, `claims` to be clear for that head and target, and `holds` to be empty. Only recorded `auto` permits the supervisor to squash. In `watch` only the user squashes. Pin `target_tip` as full OID `T`. Hold on failed, stale or uncertain facts. The gate checks incoming paths for untracked and ignored collisions, including file/directory conflicts. Renew review or claims when affected.
2. Use the agreed source checkout already on target, not the worker's checkout. Ensure no Git operation or other writer is active there. Leave hooks enabled. Never switch branches, stash or touch user work. In recorded `watch`, give the user the pinned commands and wait for the resulting commit. In recorded `auto`, run them yourself. Run a fresh gate immediately before the squash and require `target_tip=T`, `head_sha=branch_tip=H` and unchanged mode. Hold on any change.
3. Run from the owning orchestration session so the gate can recheck holds. Set `task`, `source`, `target`, `worker_branch`, `H`, `T` and the agreed commit `message` before running the block. Run it as one unit; it stops at the first failure and prints the resulting commit OID on success.

```bash
(
  set -eu
  export GIT_GRAFT_FILE=/dev/null GIT_NO_REPLACE_OBJECTS=1
  orch task gate "$task" --json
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

4. Hold on conflict, empty squash, hook rejection or unexpected state. Do not reset or retry blindly. After either actor commits, use the resulting full OID `S`. Verify its sole parent and exact nonempty tree before logging. If logging fails, reconcile the existing commit rather than squashing again.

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

**Stop:** Route the recorded `landed` event to [Settle](settle.md). Otherwise preserve the hold or wait for the user's squash.
