---
name: to-plan
description: Turn an agreed idea into a reviewed spec and a set of reasonably sized tickets, published once the user approves.
disable-model-invocation: true
---

# To Plan

Turn a finished discussion, such as a grilling session or a wayfinder map, into a **spec** and **tickets** another agent can implement. The run ends when they are published. Implementation is a separate request.

`to-spec` owns the spec's content and `to-tickets` owns how work is split. Both are user-invoked, so read them as files from your harness's skills folder: `~/.claude/skills/<name>/SKILL.md`, `~/.codex/skills/<name>/SKILL.md` or `~/.pi/agent/skills/<name>/SKILL.md`. Follow them with the changes below: nothing reaches the tracker before step 5, and their separate user check-ins become the single approval in step 4.

## 1. Settle the gaps

Read the discussion and everything it links to. Look up missing facts in the code yourself. Ask the user only for a decision that would change a ticket's outcome, scope or order; everything else goes into the spec as a stated assumption.

## 2. Draft

Write the spec and one file per ticket under `.scratch/<feature-slug>/`. Every requirement in the spec has a ticket that delivers it, and every ticket passes the size test in `to-tickets`.

## 3. Review

Give the drafts to a **fresh agent**: one that took no part in the discussion or the drafting. An external model or a built-in subagent both qualify. Send it the draft paths, the decisions and exclusions in the user's words, and the full text of [`references/plan-review.md`](references/plan-review.md). Withhold your own opinion of the plan.

Check each finding against the code before acting on it. Fix the valid ones, then send the changes and your reasons for any dropped finding back to the same agent. Finish when it approves. After three rounds in total without approval, show the user what is still open and ask whether to continue.

## 4. Approve

Show the user a table with one row per ticket: result, size, blocked by. Add the review verdict, the assumptions from step 1 and the test seams the spec chose. Revise until the user approves. A revision goes back to the reviewer if a round remains; otherwise tell the user it is unreviewed.

## 5. Publish

Publish the approved spec, then the tickets with their blocking links, as `to-tickets` describes. When they went to a tracker, remove the drafts. Return the links and name the tickets that can start now.
