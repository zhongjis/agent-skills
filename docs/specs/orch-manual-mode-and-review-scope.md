# Manual mode, review scope and orchestration instruction repairs

- **Status:** Approved by the User on 2027-01-01 after two rounds of Codex review (`global-0lbb3`, `global-ztnz7`). The revision after round 2 was not reviewed again, by the User's choice.
- **Baseline:** `agent-skills` `48dec6c`
- **Origin:** An audit of `orchestrate-mode` against `writing-for-agents`, run independently by Codex and Claude at `d956f26`, followed by design questions answered by the User on 2027-01-01. Further Codex and Claude councils checked skill invocation and the finish line at `48dec6c`.
- **Amends when it lands:** [Inbox, finish lines and worker-run reviews](orch-inbox-and-finish-lines.md) (modes, finish lines, who lands, review rounds, bot fallback), [Epic modes](orch-epic-modes.md), [ADR 0004](../adr/0004-orchestration-responsibilities.md) (mode and finish line), [ADR 0003](../adr/0003-orch-assignment-playbooks.md) (skill invocation).

## 1. Problem

The structure of the skill is sound: one user-invoked mode, scenarios by outcome, references on demand. The defects are where files and the CLI meet.

- The skill says new conversations default to `watch`. The CLI saves `dispatch`.
- `dispatch`, the unsupervised mode, has special rules in the skill, the worker contract and the CLI. The task records on the User's machine show one use, a live test. Of 56 `watch` tasks with a recorded finish line, 37 stopped at a local commit.
- Each task records a mode and a finish line. Mode said who follows the work, and the finish line said how far it goes. Once the lead follows everything, both say the same thing: 164 of 170 recorded tasks match the three modes below exactly.
- The recorded finish line cannot change. On 2026-12-27 a task recorded as local-only moved on to a PR. `orch` refused the worker's report, and the worker wrote it into the task record directly.
- Review rules are spread over four files. Two of them disagree about whether a commit made after the last round needs another review.
- `orch` cannot start a skill in a worker or reviewer. It could until `13f4014` removed that code.
- "Incremental" review means "commits after the last reviewed one". After a clean merge of the target branch, that range includes everything merged in.
- Some event routes stop one step early, and some documented commands fail.

## 2. Modes

### 2.1 The mode is the permission

| Mode | Flag | Agents may | Work normally ends when |
| --- | --- | --- | --- |
| `manual` | none, or `--manual` | commit locally | a tested local commit is ready and the User decides what is next |
| `watch` | `--watch` | also push and open a PR | the User merges |
| `auto` | `--auto` | also merge and release; the lead does both | the change is merged and released |

- The lead supervises in every mode. Workers never merge, release or land a local squash.
- `/orchestrate-mode` without a flag keeps the settings already saved for the conversation. A flag overrides the saved value. Without saved settings, including after `--off`, the mode is `manual`. The lead names the active mode in its first reply, so a retained `auto` is never a surprise.
- A task keeps its own mode when the conversation's mode changes.
- A `manual` task gets an independent review only when the User asks. This matches local tasks today.
- The lead may do small work itself when it ends locally. Work that needs a PR goes to a worker.

### 2.2 Tasks have no finish line

Remove `--delivery` and its seven values. `orch` shows what has happened, and the lead decides when the task is done.

1. **Status.** `orch task show` and `orch epic status` show the observed facts: commit, PR, checks and merge.
2. **Changing the permission.** `orch task mode <task> <mode> --file <words>` changes a task's mode and stores the User's words. The same worker and branch continue. The lead uses it only at the User's request. Workers cannot use it. Moving to `watch` or `auto` checks for a GitHub origin.
3. **Limits in words.** The stored words hold limits that the mode cannot express, such as "merge, but do not release" or "squash into `main` locally". The command accepts an unchanged mode to record a new limit. `orch` shows every entry in order beside the mode, to the worker and to the lead, including after compaction. A limit applies until a later entry lifts it. Re-importing a ticket keeps the mode and the words.
4. **Publishing.** `orch` refuses push and PR reports on a `manual` task.
5. **Local squash.** `orch task gate --local` selects the local proof explicitly. It is allowed only in `manual`. The lead squashes only when the stored words ask for it.
6. **Settlement.** `orch task settle <task>` needs every active PR merged on the recorded target, or a verified local squash. See [Task endings](orch-task-endings.md#3-endings) for other ways a task closes.
   - In `auto`, `--file` is always required. It holds either the release proof or a quote of the User's words that exclude a release. The lead judges the content. `orch` only checks that it is not empty.
   - Any other successful close needs `--unlanded` and a written reason. It keeps the branch.
   - Settlement lets dependent tasks start and land. With `--unlanded` that is a deliberate choice, and the reason says so.
   - An open PR may be closed out with `--unlanded`, for example after "only open the PR". An active PR that was closed without merging never counts as success. A PR that the worker replaced is ignored.

`orch` cannot stop `git push` or `gh pr merge`. It records the permission and checks reports, the gate and settlement against it. The accepted cost is that an unusual limit is a sentence the lead must follow, not a value `orch` can check.

**Life of a `manual` task**

1. The worker reports its local commit. The lead checks it, tells the User, and keeps the task open. A ready commit is no longer a reason to settle.
2. "Open a PR": the lead runs `orch task mode <task> watch` with the User's words and instructs the same worker. The first review covers the whole branch before the push. The normal `watch` path follows: PR, gate, User merge, settlement.
3. "Merge it": the lead switches the task to `auto` with those words, passes the gate, merges and settles. It asks first when a release step exists that the User did not mention.
4. "That's all", or the User moves on: the lead settles with `--unlanded`. Work requested after that starts a linked task from the retained branch.

If the lead made the commit itself, "open a PR" starts a worker with the usual `--base`, for example `main`. The worker's first step is to merge the lead's branch into its own. The lead's checkout stays as it is, and the first review sees the lead's commit, because the recorded base is still `main`. Tested in a scratch repository. Starting the worker from the lead's branch instead would hide that commit from the review.

A request can end at a push or an open PR:

- **Without a review plan,** the worker's `pushed` or `pr-opened` report wakes the lead.
- **With a review plan,** those reports do not wake the lead. The worker reports `done` when it reaches the stored limit, and that report needs neither a PR nor finished checks beyond the limit. The plan and its completed reviews stay recorded.

In both cases the lead closes the task with `--unlanded`.

### 2.3 `dispatch` is removed

`manual` replaces `dispatch` as the default and as a mode name. Nothing runs unsupervised inside orchestrate mode. To let work continue without this conversation, use [handoff](../../skills/productivity/orchestrate-mode/references/handoff.md).

Remove with it:

- Launch-only delivery, and the rule that the lead only relays a worker's news.
- Worker landing: merging, releasing, running the gate and recording `ready`. Only the lead does these.
- The ban on lead-run independent review in the default mode.
- The separate startup for repositories without a GitHub origin. `manual` works there. `watch` and `auto` need GitHub.
- The ban on `--max` in the default mode. The cap applies in every mode.

### 2.4 Migration

- `--mode dispatch` fails with an error that names `manual` and handoff. `--delivery` fails with an error that names the modes.
- Saved conversation settings that say `dispatch` are read as `manual`.
- Closed tasks stay as they are.
- New tasks record a marker that they use modes as permissions. A task without it is old. `orch` reads only these old pairs directly:

| Recorded | Read as |
| --- | --- |
| `watch` with `local` or `none` | `manual` |
| `watch` with `pr-ready` or `pr` | `watch` |
| `auto` with `released` or `pr` | `auto` |

Every other open old task is held, including all `dispatch` tasks and tasks with a missing value. The error shows the old values and names `orch task mode`. The lead passes the User's original words when it can find them and they authorize the new mode and limit. Otherwise it asks the User. The lead's own summary of the old record is not permission: for example, an old `watch` task with a local squash let only the User squash. A pushed task without GitHub can only become `manual`. The command then writes the marker. Nothing else is converted, so no task gains permission by a guess.

On the User's machine, 18 tasks were open on 2027-01-01: 10 are read directly and 8 are held (6 `pushed` or `pr-open`, 2 without a finish line).

Before upgrading, close or hand over any running `dispatch` worker, because it follows instructions it already received.

## 3. Review scope policy

### 3.1 Policy

1. The first review covers everything the agent changed.
2. Later reviews are incremental.
3. At most two incremental reviews follow. The limit covers our own reviewer for the whole task, before and after a PR opens. Online review bots do not count.
4. **Incremental** means the branch's own changes that no completed review has seen, plus blocking findings that are still open.

Details that follow from the policy:

- **When a follow-up runs.** Only when the last review reported a blocking finding. Otherwise the lead checks later changes itself and the work continues. When the User adds work after a clean review, the lead says that the new part has no independent review, and the User can ask for one.
- **What counts as one review.** All scopes at one commit, for example code and visual, are one review. The count continues when a PR opens, when the plan changes and when a reviewer is replaced.
- **A replacement reviewer** starts from what completed reviews have already covered, not from the beginning.
- **No unseen change** means no new review. Open blocking findings stay open, and the waiting worker is told so.
- **At the limit,** the worker fixes the remaining valid findings and proves each fix with a focused test. The lead checks that evidence, and the work continues as its mode allows.
- **Another limit** applies only when the User asks for one.

Each submitted finding gains a required `blocking` value, `true` or `false`, beside `id` and `text`. The text stays unchanged. Findings submitted before this change count as blocking. The CLI enforces this rule for worker-requested reviews; the lead applies it to lead-run reviews using the same incremental range. `orch task gate` shows unseen changes, and holds only when a blocking finding is unresolved or a required follow-up is missing.

This replaces the extra local round after a PR opens, and the sentence that every new head needs a new review.

### 3.2 Computing the unseen changes

Every completed review records the commit it reviewed and the base it compared against. To find what is new, apply the reviewed changes to the branch's current base and compare the result with the new head:

```bash
base=$(git merge-base "$target" "$head")
out=$(git merge-tree --write-tree --name-only --no-messages --merge-base="$reviewed_base" "$base" "$reviewed"); status=$?
git diff "$(head -1 <<<"$out")" "$head"     # the unseen changes
[ "$status" = 1 ] && sed 1d <<<"$out"       # files in conflict: always part of the review
```

- `target` is the branch this work is based on. In a stack that is the parent branch, not the final landing target.
- Status 0 is clean and 1 is a conflict. Anything else is an error, not an empty result.
- Files in conflict are always reviewed, even when the comparison shows no difference, because someone chose how to resolve them.
- For a standalone round without a target, say no target was recorded and use `covered..head` when the last reviewed commit is known. Otherwise, without a recorded base or reviewed commit, say so and review in full.

Results from scratch repositories with Git 2.56:

| Change since the last review | Today | New |
| --- | --- | --- |
| New commit, with or without a rebase | the new commit | the new commit |
| Clean rebase | nothing | nothing |
| Clean merge of the target branch | everything merged in | nothing |
| Rebase, then squash into one commit | the branch's own code again | nothing |
| Merge with a conflict | the resolution and the rest of the merge | only the conflicted file |
| The target deleted a file and the branch kept its edit | not measured | that file |
| Stacked branch after its parent was amended | not measured | nothing |
| An already reviewed merge, replayed on a reworded target commit | not measured | nothing |
| A reviewed file renamed or dropped | not measured | that file |
| The first half landed separately in a revised form | not measured | that file, although the branch no longer changes it |

The last row is a known limit: it shows one file too many and hides nothing.

One implementation owns this. The `axis-review` script `review-diff.sh` and `orch agent round` must give the same range. The script accepts the recorded base together with the last reviewed commit, and reports an empty range as a result instead of an error. `--repin` and the `git range-diff` path become unnecessary.

### 3.3 What blocks

`axis-review` owns severity. `orchestrate-mode` defines no blocker list of its own.

Ordinary severity does not change: a real correctness defect still blocks. Only these rules are new:

- An edge case blocks only when the reviewer names a realistic way it happens in normal use, and the harm it causes.
- Data loss and security holes block even when they are rare.
- Missing tests block only when the task asked for them, or when the main changed behavior has no test.
- An edge case or missing test that does not meet these rules is a suggestion. List it in the PR and patch it later if it happens.

Plan reviews keep their own checklist from `to-plan`.

### 3.4 Unavailable review bots

Do not wait for an unavailable PR review bot, and do not run a replacement local review. A bot is unavailable when one of these is true at the current commit:

- its check finished as skipped;
- the bot itself posted that it reached a usage or rate limit, after the first check on the current commit started. An older comment, or one that cannot be dated, is ignored, and the window below applies. `orch` must add the creation time to its comment query;
- it has not finished when the existing 15-minute observation window ends.

An in-progress bot check takes precedence over a limit notice inside the window. A check that the repository requires must still pass, even when a bot owns it. CI, unresolved threads and required human approvals still apply. One unavailable bot does not excuse another that is still working.

`orch gh watch`, `orch gh status`, `orch task gate` and the Python fallback in `babysit-pr` classify each bot the same way. A skipped or currently limited bot stops holding immediately. Keep exit codes, JSON keys and approval behavior. On `bot_timeout` (exit 3), go to the gate without a replacement review or User question. Only announce readiness after the gate clears, including required approvals.

### 3.5 One owner

One `orchestrate-mode` reference holds section 3.1 and links to `axis-review` for method and severity. These files keep only their own procedure: `scenarios/code-review.md`, `references/reviewer.md`, `references/review-before-delivery.md`, `references/pull-request.md`. Merge any that have nothing left to own.

## 4. Handling findings

- The worker handles review findings with `address-comments`, on a PR and before one exists. It answers each finding with fix, disagree or left open.
- `orchestrate-mode` keeps only the lead's part: decide what the worker sends up, and ask the User when the decision is theirs.
- Findings reach the worker in the reviewer's own words. The lead never rewrites them.

### 4.1 `address-comments` accepts our findings

Keep the findings format. Add one short paragraph near the top of the skill that sends the agent straight to the parts it needs. For findings from `orch`:

- Use triage, the three verdicts, planning, fixing and local verification.
- Skip PR checkout, fetching comments, thread states, GitHub replies and PR checks.
- Commit locally. Push only when the task allows it.
- **The worker requested the review:** read the findings with `orch agent result <name> --report <id> --json`, and record each outcome with `orch task finding`: fix as `fixed`; disagree as `sent-to-lead`; left open as `sent-to-lead`, or as `listed` for an accepted unlikely case.
- **The lead ran the review:** the lead's message holds the original findings. The worker answers each ID in its next report, because `orch task finding` refuses reviews the worker did not request.

Use on GitHub PR comments does not change.

### 4.2 `orch` starts skills in its messages

When `orch` sends a message to an agent, it can name a skill. `orch` writes the skill in the form that agent understands, in the same message as the instruction. The user-only flag in a skill's header does not matter here, because that flag only stops an agent from starting the skill by itself.

| Agent | Form | Delivery | Evidence |
| --- | --- | --- | --- |
| Claude Code | `/name` at the start of the prompt | First prompt at launch. In a running session, type one line that holds the command and the instruction pointer, because pasted text does not run slash commands. | Tested at launch and in a later prompt |
| Codex | `$name` | In the message text | Tested at launch and in a later prompt |
| Pi | `$skill:name` | In the message text, through the local `inline-skills` extension | Tested at launch and in a later prompt |
| Grok, which is also Cursor's CLI | `/name` | Type at an empty, idle prompt. Keep the instruction pending during a turn. | A live probe loaded the skill when idle but received plain text while working. |
| agy | `/name` | At the start of the prompt | From its help text only. The account is blocked, see section 6. |
| Copilot | `/name` | At the start of the prompt | The form `ba3ceea` used. Not installed here, so untested. |

On this machine `cursor-agent` and `agent` are the Grok binary, so `orch` needs one `grok` entry for both names.

- Commands: an optional skill name on `orch agent start worker`, `orch agent start reviewer`, `orch agent round` and `orch agent send`. Validate it as a bare skill name. Never take it from findings, tickets or other agents' text.
- Uses: reviewers start with `axis-review`. Workers receive findings with `address-comments`.
- `ba3ceea` had this translation. `13f4014` removed it on purpose: playbooks and briefs would name the methods, and agents would load them. That works for `tdd`, which agents may start themselves. It broke `axis-review`, which was already user-only and had been started for every task review. Restore the translation only, not the separate skill list. Amend ADR 0003.
- `ba3ceea` covered launch and cleared sessions, not ordinary messages to a running agent. That part is new.
- `axis-review` is the default only for code reviews. Plan reviews use the same command with their own checklist and no skill.
- Typing into a running Claude session must not submit a person's unfinished text. Check that the prompt is empty, or refuse and keep the instruction pending. `hc send` waits for a draft, but `hc keys` does not.

**The lead prepares the worker before a reviewer runs.** With a review plan, findings wake the worker through the inbox listener, not through a message from `orch`. That wake cannot start a skill: Claude's wake is hook output, and the inbox contract forbids typing a result into a terminal. So the skill starts earlier, in a normal message:

- The lead sends `orch agent send <worker> --skill address-comments --file <note>`. The note says that no findings exist yet, which reviews are coming, how many rounds there are, how the worker will get the findings, and that it continues its current work until then.
- **With a review plan,** the lead sends it once, after it has checked the worker's plan and before the worker requests its first review.
- **When the lead runs the review,** it sends the message just before it starts the reviewer.
- The wake-up stays a plain pointer. `orch agent context` restores the message after compaction, including the skill. The listeners in `nix-config` do not change.
- The paragraph in `address-comments` covers this case: when no findings exist yet, the agent learns the procedure, changes nothing, and waits for the findings.

## 5. Instruction repairs

Each repair stays within the word limits in `tests/instruction-budgets.txt`. Pay for additions by deleting duplicates.

| Problem | Repair |
| --- | --- |
| A planned task's `done` is never routed to readiness or merge. In `auto`, the lead waits for a merge that only it can make. | Route `done` through the audit, then the gate, then to the merge in `auto` or to the User in `watch`. In `manual`, tell the User the commit is ready. |
| `orch gh watch --until ready` ignores required approvals and draft state. | Require a clear `orch task gate` before telling the User that a PR is ready. |
| A local squash stops for good when the target branch has moved. | The worker merges the target and reruns the tests. Section 3.2 decides whether anything needs review. Then renew the claims and run the gate again. |
| The squash script prints the gate result but checks neither mode nor target. | Stop unless the result shows a `manual` task, the agreed target and the pinned commits. |
| The documented council command omits the required `--model`. `selection.md` presents `agent start` as an eligibility check, but it launches an agent. | Add `--model`. State that a successful start is the launch. |
| Recovery after compaction misses running councils. `supervise.md` also gives the lead a command that only workers can use. | Add `orch agent ls`. Read a worker's assignment with `orch task show <task> --json`. |
| It is unclear when a worker may run its own reviews. | Allow a review plan for agents with a verified inbox wake: Claude, Codex and Pi inside Herdr. For Grok, agy and Copilot the lead runs the reviews. Choose before the task records a plan, because `orch` refuses lead-run reviews on a planned task. |
| A task question needs a task, but a council has none. | Without a task, ask the User directly. |
| Follow-up gaps are collected after settlement has already closed the worker. | Collect them before settlement. |
| `SKILL.md` and `supervise.md` contain sentences that are too short to have one meaning: "only here", "Never upgrade tasks", "If stopped in background". | Rewrite them with their subject and object. |

Delete: the output-format line in `SKILL.md`, which repeats `orch --skill`; "Use backup refs for recovery" in `worker.md`. Move the history-rewrite rule out of `supervise.md` to publication.

## 6. Every supported agent, in code and docs

`orch` supports Pi, Claude Code, Codex, agy, Copilot and Grok. Changes often cover the first three and miss the rest. For example, `orch/references/inbox.md` has no entry for Copilot or Grok.

- **Code.** Skill forms live in one table keyed by every agent kind, so a missing entry fails the type check.
- **Docs.** `orch/references/inbox.md` and a new agent table in `docs/orchestration.md` state what each supported agent can do: start and resume, skill form, inbox wake, review plan, compaction recovery. "Not supported" and "untested" are valid entries. An absent agent is not.
- **Check.** A repository test reads the list of agent kinds and fails when one is missing from either table. Its error names the agent and the file.
- **Rule.** `orch/AGENTS.md` points to that test instead of repeating the list.

**agy is blocked now.** On 2027-01-01 agy 1.6.4 answered a test prompt with error 403: the service is disabled for this account for a terms-of-service violation, with a link to appeal. Gemini is already disabled in `orch config`. Ship the agy entry marked untested, and test it if access returns.

## 7. Order of work and checks

One worker implements ten parts in order on `w-orch-manual-mode-redesign`. Each part includes its own instructions, docs, tests and evals. Run focused tests, `bun run typecheck` in `orch/` and `bash tests/instruction-budget.sh` after each part. Keep `orch/src/skill.md` within 525 words. Give the new review reference its own budget.

| # | Part | Needs | Main checks |
| --- | --- | --- | --- |
| 1 | **Incremental range** (3.2) in the script and `orch agent round` | | One fixture per table row through both callers. Conflict, error, missing base, empty range. |
| 2 | **Review rounds and blocking findings** (3.1, 3.3, 3.5): the finding field, one rule for request, start and audit, and the single review reference | 1 | A clean review followed by a small fix. A replaced reviewer. A clean review followed by newly requested work. A fourth request across PR creation. Open blockers with an empty range. |
| 3 | **Unavailable bots** (3.4) | | Watch and gate together: skipped, rate-limited, silent, one active and one unavailable, an old rate-limit comment after a new push, a required check, a missing approval. Python parity. |
| 4 | **Skills in messages** (4.2 without findings) and the agent tables (6). Reviewers start with `axis-review`. | | All six forms. Live launch, message and review round on every installed agent. An unfinished draft survives. |
| 5 | **Findings through `address-comments`** (4.1, the lead's part of 4, the preparation message in 4.2, and the review plan repair in 5) | 4 | Both routes without a push or GitHub reply. A prepared worker changes nothing before findings arrive, then uses the skill when they do, also after compaction. One live run each on Claude, Codex and Pi. |
| 6 | **Accept the new records** (2.2 items 1 to 3): the marker, `orch task mode` and the stored words. Every reader accepts a task without a finish line: worker start, reports, gate, settlement, takeover, notices. Defaults and old tasks do not change. | | New and old records through every reader. Words survive compaction and re-import. A worker cannot change a mode. |
| 7 | **Local squash** (2.2 item 5) with the squash repairs from section 5 | 1, 6 | Two parallel squashes. A moved target. A wrong mode or target is refused. |
| 8 | **Publishing and closing** (2.2 items 4 and 6) with the `done` route, the gate and the follow-up repairs from section 5 | 2, 3, 6 | The life of a `manual` task end to end, including a lead's commit and a PR-only request with and without a review plan. "Do not release" after compaction. A missing proof or reason is refused. Merged, unlanded, closed and replaced PRs. A dependent task held, then released. |
| 9 | **Switch over** (2.1, 2.3, 2.4): `manual` becomes the default, `dispatch` and `--delivery` are refused, worker landing goes away, old tasks are read or held | 7, 8 | Fresh default, `--off`, saved `dispatch`, retained and overriding flags, `manual` with `--max` and without GitHub. Every old pair, an old local squash, a pushed task without GitHub, closed tasks. No worker can land. |
| 10 | **Remaining repairs** from section 5: council command, recovery, unclear sentences, duplicates | 9 | Council launch, recovery with a running council, a question without a task. Update the mode eval that expects backup refs. |

Only part 9 changes the default and switches running work to the new behavior. Keep unfinished changes off `main`: a development checkout runs `orch` from its source, so changes there affect live sessions. Incorporate the latest `main`, then run `nix flake check path:.` and `nix build path:.#orch` once on the final commit. Land the branch on `main` once, after every task on the old version has settled. Update `orch/RULES.md`, `orch/GLOSSARY.md`, the contracts, `publish.md`, `docs/orchestration.md` and `skills/AGENTS.md` in the part that changes them. `tests/skill-evals.py` must include `address-comments` in its isolated copy for part 5.
