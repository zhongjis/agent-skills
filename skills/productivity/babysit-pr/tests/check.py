#!/usr/bin/env python3
"""Offline checks for pr-wait's review-bot gate and single-shot CLI."""

import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import TypedDict

sys.dont_write_bytecode = True
script = Path(__file__).resolve().parent.parent / "scripts" / "pr-wait"
loader = importlib.machinery.SourceFileLoader("pr_wait", str(script))
spec = importlib.util.spec_from_loader("pr_wait", loader)
pr_wait = importlib.util.module_from_spec(spec)
loader.exec_module(pr_wait)
pr_wait.STATE_DIR = Path(tempfile.mkdtemp())

HEAD = "a" * 40
BOT = "Bot"


def codex_summary(sha: str, status: str) -> dict:
    state = {"code_review": {"commit_sha": sha, "status": status, "has_any_findings": False}}
    body = f"<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {json.dumps(state)} -->\n`{sha[:7]}`"
    return {"id": "codex", "url": "u", "body": body, "author": {"login": "chatgpt-codex-connector[bot]", "__typename": BOT}}


def coderabbit_review(sha: str) -> dict:
    return {"id": "cr", "url": "u", "state": "COMMENTED", "body": "", "commit": {"oid": sha},
            "author": {"login": "coderabbitai[bot]", "__typename": BOT}}


def coderabbit_rate_limited() -> dict:
    return {"id": "crl", "url": "u", "body": "rate limited", "author": {"login": "coderabbitai[bot]", "__typename": BOT}}


def outcome(comments: list, reviews: list, extra_checks: dict | None = None, bot_window: int = 900) -> int | None:
    """Exit code after two polls (green needs two identical check snapshots), or None while waiting."""
    pr = {
        "url": "u", "state": "OPEN", "headRefOid": HEAD, "baseRefName": "main", "mergeStateStatus": "CLEAN",
        "author": {"login": "me"}, "baseRef": None, "viewer": "me",
        "comments": {"nodes": comments}, "reviews": {"nodes": reviews}, "reviewThreads": {"nodes": []},
    }
    watcher = pr_wait.Watcher("o/r", 1, "ready", 5, bot_window)
    watcher.path.unlink(missing_ok=True)
    watcher.required = {"unit"}
    watcher.fetch_pr = lambda: pr
    checks = {"unit": {"name": "unit", "bucket": "pass", "link": "l", "description": ""}, **(extra_checks or {})}
    bots = {"coderabbit": {"CodeRabbit": checks["CodeRabbit"]}} if "CodeRabbit" in checks else {}
    watcher.fetch_checks = lambda head: pr_wait.HeadChecks(checks, bots, set(checks) - {"CodeRabbit"})
    global printed
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            watcher.poll()
            watcher.poll()
    except SystemExit as stop:
        return stop.code
    finally:
        printed = out.getvalue()
    return None


assert outcome([codex_summary(HEAD, "completed")], [coderabbit_review(HEAD)]) == 0, "both bots done"
assert outcome([codex_summary(HEAD, "completed")], []) == 0, "absent bot is not waited on"
assert outcome([codex_summary(HEAD, "in_progress")], []) is None, "running Codex review is not done"
assert outcome([codex_summary("b" * 40, "completed")], []) is None, "Codex reviewed an older head"
assert outcome([codex_summary(HEAD, "completed"), coderabbit_rate_limited()], []) is None, "seen CodeRabbit gates"
skip = {"CodeRabbit": {"name": "CodeRabbit", "bucket": "skipping", "link": "l", "description": ""}}
assert outcome([codex_summary(HEAD, "completed"), coderabbit_rate_limited()], [], skip) == 0, "skipped bot does not block"
assert outcome([], [], skip | {"optional": {"bucket": "pending"}}) is None
assert outcome([], [], skip | {"optional": {"bucket": "fail", "link": "u"}}) == 1
assert outcome([], [], skip) == 0
assert "coderabbit skipped" in printed and "coderabbit done" not in printed, printed
assert outcome([codex_summary(HEAD, "in_progress")], [], bot_window=0) == 3, "silent bot ends the wait"
assert f"bots silent on {HEAD[:7]} after 0m: " in printed and "codex pending" in printed, printed
assert not pr_wait.codex_reviewed([{"body": "<!-- codex-review-state:v1 {broken -->"}], HEAD)
malformed_marker = codex_summary(HEAD, "in_progress") | {"body": '<!-- codex-review-state:v1 {"code_review":null} -->'}
assert outcome([malformed_marker], []) is None, "malformed Codex state is not complete"
current_codex_review = coderabbit_review(HEAD) | {"author": malformed_marker["author"]}
assert outcome([malformed_marker], [current_codex_review]) == 0, "current review wins over malformed summary"


@dataclass(frozen=True, slots=True)
class OnceFixture:
    state: str
    head: str
    queue: str | None
    merge: str | None
    checks: dict[str, str]
    required: tuple[str, ...]
    codex_status: str
    codex_note: str = ""
    codex_login: str = "chatgpt-codex-connector[bot]"
    actor_type: str = "Bot"
    codex_on_head: bool = False
    codex_app: str | None = None
    check_head: str | None = None
    newer_checks: dict[str, str] | None = None
    base: str = "main"
    more_threads: bool = False
    failed_endpoint: str | None = None
    bad_graphql: bool = False
    check_response_head: str | None = None
    retry_check: str | None = None
    queued_retry: bool = False
    missing_page_info: bool = False
    bad_check_name: bool = False
    bad_check_suite: bool = False
    bad_check_page: bool = False


class CheckResult(TypedDict):
    status: str
    buckets: dict[str, str]


class OnceResult(TypedDict):
    state: str
    head_sha: str
    merge_commit_sha: str | None
    merge_queue_state: str | None
    checks: CheckResult
    bots: dict[str, str]
    bot_state_hash: str
    unresolved_threads: int | None
    bot_window_started_at: float | None
    status: str
    exit_code: int


FAKE_GH = """
import json
import sys
from pathlib import Path

root = Path(__file__).parent
fixture = json.loads((root / 'github.json').read_text())
args = sys.argv[1:]
with (root / 'calls').open('a') as calls:
    print(' '.join(args[:2]), file=calls)
if args[:2] == ['api', 'graphql'] and any(arg.startswith('head=') for arg in args):
    head = next(arg.removeprefix('head=') for arg in args if arg.startswith('head='))
    assert '--paginate' in args and '--slurp' in args, args
    expected = fixture['check_head'] or fixture['head']
    buckets = fixture['checks'] if head == expected else (fixture['newer_checks'] or {})
    states = {'pass': ('COMPLETED', 'SUCCESS'), 'fail': ('COMPLETED', 'FAILURE'),
              'skipping': ('COMPLETED', 'SKIPPED'), 'pending': ('IN_PROGRESS', None)}
    nodes = []
    for name, bucket in buckets.items():
        slug = fixture['codex_app'] if name == 'Codex' else 'github-actions'
        suite = {'app': {'slug': slug} if slug else None}
        nodes.append({'__typename': 'CheckRun', 'name': None if fixture['bad_check_name'] else name,
                      'status': states[bucket][0], 'conclusion': states[bucket][1],
                      'startedAt': '2026-11-30T01:00:00Z',
                      'checkSuite': 'invalid' if fixture['bad_check_suite'] else suite})
    def page(checks, more=False):
        next_page = None if fixture['bad_check_page'] else more
        rollup = {'contexts': {'nodes': checks, 'pageInfo': {'hasNextPage': next_page, 'endCursor': 'cursor'}}}
        commit = {'oid': fixture['check_response_head'] or head, 'statusCheckRollup': rollup}
        return {'data': {'repository': {'object': commit}}}
    retry = fixture['retry_check']
    if retry:
        stale = next(row for row in nodes if row['name'] == retry) | {
            'conclusion': 'FAILURE', 'startedAt': '2026-11-30T00:00:00Z'}
        print(json.dumps([page([stale], more=True), page(nodes)]))
    elif fixture['queued_retry']:
        queued = nodes[0] | {'status': 'QUEUED', 'conclusion': None, 'startedAt': None}
        print(json.dumps([page([*nodes, queued])]))
    else:
        print(json.dumps([page(nodes)]))
elif args[:2] == ['api', 'graphql']:
    if fixture['bad_graphql']:
        print('{}')
        sys.exit(0)
    query = args[3]
    legacy = 'pr view' in (root / 'calls').read_text().splitlines()
    assert ('mergeQueueEntry { state }' in query and 'mergeCommit { oid }' in query) != legacy
    review = {'commit_sha': fixture['head'], 'status': fixture['codex_status']}
    marker = json.dumps({'code_review': None if fixture['codex_status'] == 'malformed' else review})
    author = {'login': fixture['codex_login'], '__typename': fixture['actor_type']}
    comments = [{'id': 'summary', 'url': 'u', 'body': f'<!-- codex-review-state:v1 {marker} -->{fixture["codex_note"]}',
                 'author': author}]
    reviews = [{'id': 'review', 'state': 'COMMENTED', 'body': '', 'commit': {'oid': fixture['head']},
                'author': author}] if fixture['codex_on_head'] else []
    pr = {'url': 'https://github.com/o/r/pull/1', 'state': fixture['state'],
          'headRefOid': fixture['head'], 'mergeStateStatus': 'CLEAN',
          'baseRefName': fixture['base'], 'comments': {'nodes': comments}, 'reviews': {'nodes': reviews},
          'reviewThreads': {'nodes': []},
          'mergeCommit': {'oid': fixture['merge']} if fixture['merge'] else None,
          'mergeQueueEntry': {'state': fixture['queue']} if fixture['queue'] else None}
    if 'hasPreviousPage' in query and not fixture['missing_page_info']:
        pr['reviewThreads']['pageInfo'] = {'hasPreviousPage': fixture['more_threads']}
    print(json.dumps({'data': {'repository': {'pullRequest': pr}, 'viewer': {'login': 'me'}}}))
elif args[:2] == ['pr', 'view']:
    print('{"number": 1}')
elif args[:2] == ['pr', 'checks']:
    buckets = fixture['newer_checks'] or fixture['checks']
    print(json.dumps([{'name': name, 'bucket': bucket} for name, bucket in buckets.items()]))
elif args[0] == 'api':
    from urllib.parse import quote

    branch = quote(fixture['base'], safe='')
    if args[1] == fixture['failed_endpoint']:
        print('gh: Forbidden (HTTP 403)', file=sys.stderr)
        sys.exit(1)
    if args[1] == f'repos/o/r/rules/branches/{branch}':
        for name in fixture['required']:
            print(name)
    else:
        assert args[1] == f'repos/o/r/branches/{branch}/protection/required_status_checks', args
        print('gh: Not Found (HTTP 404)', file=sys.stderr)
        sys.exit(1)
else:
    sys.exit(f'unexpected gh arguments: {args!r}')
"""


def run_once(root: Path, fixture: OnceFixture) -> tuple[int, OnceResult]:
    result = run_fixture_once(root, fixture)
    assert len(result.stdout.splitlines()) == 1 and not result.stderr, result
    snapshot: OnceResult = json.loads(result.stdout)
    assert snapshot["exit_code"] == result.returncode, result
    return result.returncode, snapshot


def run_fixture_once(root: Path, fixture: OnceFixture) -> subprocess.CompletedProcess[str]:
    _ = (root / "github.json").write_text(json.dumps(asdict(fixture)))
    (root / "calls").unlink(missing_ok=True)
    return run_cli(root, "--once", "--json")


def run_cli(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = {
        **os.environ,
        "HOME": str(root),
        "PATH": f"{root}{os.pathsep}{os.environ['PATH']}",
        "PR_WAIT_STATE_DIR": str(root / "state"),
    }
    return subprocess.run([str(script), "1", "--repo", "o/r", *args],
                          check=False, env=env, capture_output=True, text=True, timeout=5)


def check_error(root: Path, fixture: OnceFixture, reason: str) -> None:
    result = run_fixture_once(root, fixture)
    assert result.returncode == 2 and len(result.stdout.splitlines()) == 1, result
    error = json.loads(result.stdout)
    assert error["exit_code"] == 2 and error["status"] == "error" and reason in error["error"], result


def check_once(root: Path) -> None:
    gh = root / "gh"
    _ = gh.write_text(f"#!{sys.executable}\n{FAKE_GH}")
    gh.chmod(0o755)
    ready = OnceFixture(
        state="OPEN", head=HEAD, queue=None, merge=None,
        checks={"unit": "pass", "docs": "skipping"}, required=(), codex_status="completed",
    )
    code, result = run_once(root, ready)
    assert (code, result["status"], result["state"], result["head_sha"]) == (0, "ready", "OPEN", HEAD), result
    assert result["checks"] == {"status": "green", "buckets": {"unit": "pass", "docs": "skipping"}}, result
    assert result["bots"] == {"codex": "done"} and result["merge_queue_state"] is None, result
    code, result = run_once(root, replace(ready, checks={"unit": "pending"}, queue="AWAITING_CHECKS"))
    assert (code, result["status"], result["checks"]["status"], result["merge_queue_state"]) == (
        4, "waiting", "pending", "AWAITING_CHECKS",
    ), result
    raced = replace(ready, head="e" * 40, check_head="e" * 40,
                    checks={"unit": "pending"}, newer_checks={"unit": "pass"})
    code, result = run_once(root, raced)
    assert (code, result["head_sha"], result["bot_window_started_at"]) == (4, raced.head, None), result
    check_error(root, replace(raced, check_response_head="f" * 40), "did not match head")
    code, retried = run_once(root, replace(ready, retry_check="unit"))
    assert code == 0 and retried["checks"]["buckets"]["unit"] == "pass", retried
    code, queued = run_once(root, replace(ready, head="9" * 40, queued_retry=True))
    assert (code, queued["checks"]["buckets"]["unit"], queued["bot_window_started_at"]) == (4, "pending", None), queued
    code, result = run_once(root, replace(ready, base="release/1.x", required=("not registered",)))
    assert code == 4 and result["checks"]["buckets"]["not registered"] == "pending", result
    code, result = run_once(root, replace(ready, checks={"unit": "pass", "external": "fail"}, required=("unit",)))
    assert (code, result["status"], result["checks"]["status"]) == (1, "blocked", "failed"), result

    unknown = replace(ready, codex_login="my-codex-bot[bot]", checks={"unit": "pass", "Codex": "pass"},
                      codex_app="github-actions")
    code, result = run_once(root, unknown)
    assert code == 4 and result["bots"] == {}, result
    code, verified = run_once(root, replace(unknown, codex_app="chatgpt-codex-connector"))
    assert code == 0 and verified["bots"] == {"codex": "done"}, verified
    code, human = run_once(root, replace(ready, actor_type="User"))
    assert code == 4 and human["bots"] == {} and human["bot_state_hash"] == result["bot_state_hash"], human
    code, malformed = run_once(root, replace(ready, codex_status="malformed"))
    assert code == 4 and malformed["bots"] == {"codex": "pending"}, malformed
    code, reviewed = run_once(root, replace(ready, codex_status="malformed", codex_on_head=True))
    assert code == 0 and reviewed["bots"] == {"codex": "done"}, reviewed

    endpoint = "repos/o/r/rules/branches/main"
    check_error(root, replace(ready, more_threads=True), "review threads")
    check_error(root, replace(ready, failed_endpoint=endpoint), endpoint)
    check_error(root, replace(ready, bad_graphql=True), "pull request")
    check_error(root, replace(ready, missing_page_info=True), "pageInfo")
    check_error(root, replace(ready, bad_check_name=True), "check run name")
    check_error(root, replace(ready, bad_check_suite=True), "checkSuite")
    check_error(root, replace(ready, bad_check_page=True), "hasNextPage")

    merge_sha = "c" * 40
    for more_threads, unresolved in ((False, 0), (True, None)):
        code, result = run_once(root, replace(ready, state="MERGED", merge=merge_sha, more_threads=more_threads))
        assert (code, result["state"], result["status"], result["head_sha"], result["merge_commit_sha"]) == (
            0, "MERGED", "merged", HEAD, merge_sha,
        ), result
        assert result["unresolved_threads"] == unresolved, result
        code, result = run_once(root, replace(ready, state="CLOSED", more_threads=more_threads))
        assert (code, result["state"], result["status"], result["head_sha"], result["merge_commit_sha"]) == (
            1, "CLOSED", "closed", HEAD, None,
        ), result
        assert result["unresolved_threads"] == unresolved, result
    watcher = run_cli(root)
    assert (watcher.returncode, watcher.stdout) == (1, "#1 closed without merging: https://github.com/o/r/pull/1\n"), watcher

    waiting = replace(ready, head="b" * 40, codex_status="in_progress")
    before = set((root / "state" / "bot-windows").iterdir())
    code, result = run_once(root, replace(waiting, checks={"unit": "pending"}))
    assert code == 4 and result["bot_window_started_at"] is None, result
    code, first = run_once(root, waiting)
    assert code == 4 and first["bots"] == {"codex": "pending"}, first
    assert isinstance(first["bot_window_started_at"], float), first
    code, repeat = run_once(root, replace(waiting, checks={"docs": "skipping", "unit": "pass"}))
    assert code == 4 and repeat == first, (first, repeat)
    code, edited = run_once(root, replace(waiting, codex_note="New summary"))
    assert code == 4 and edited["bots"] == first["bots"] and edited["bot_state_hash"] != first["bot_state_hash"], edited
    code, completed = run_once(root, replace(waiting, codex_status="completed"))
    assert code == 0 and completed["bot_state_hash"] != first["bot_state_hash"], completed
    window, = set((root / "state" / "bot-windows").iterdir()) - before
    previous_start = int(time.time()) - 901
    os.utime(window, (previous_start, previous_start))
    code, elapsed = run_once(root, waiting)
    assert (code, elapsed["status"], elapsed["bot_window_started_at"]) == (3, "bot_timeout", previous_start), elapsed
    code, changed = run_once(root, replace(waiting, head="d" * 40))
    changed_start = changed["bot_window_started_at"]
    assert code == 4 and changed_start is not None and changed_start > previous_start, changed
    code, old_head = run_once(root, waiting)
    assert code == 3 and old_head["bot_window_started_at"] == previous_start, old_head


with tempfile.TemporaryDirectory() as directory:
    check_once(Path(directory))
print("pr-wait checks passed")
