# Review a fixed artifact

## Establish the target

Pin the version. Give each reviewer a self-contained read-only brief with intent, agreed spec, decisions, current behavior, exclusions, scope, method and verdict format. Include efficiency and scope creep. Require locations and command output for runtime claims. No findings is valid. Freeze the target through collection. Share neither your conclusions nor peers' answers during a round.

## Choose the review method

### Code changes

Instruct the reviewer to use `axis-review` in the brief. Pin the branch range and head; for a later round pin the last reviewed head. For UI changes launch eligible main and visual reviewers together. Supply captures, target and reproducible UI setup. Require `file:line` evidence in the brief. Reviewers must not edit project files or post comments. Keep the same eligible reviewer per scope.

Before push, run one whole-branch review and at most two incremental rounds, unless the User sets another cap. Fix valid findings from every round. The cap only decides whether another review follows. `axis-review` defines what an incremental round covers and what can block. After push follow [Pull request](../references/pull-request.md).

### Plans and specifications

Pin a named version. Include decisions, exclusions, constraints and criteria. Ask for section locations and a verdict: `approved`, `changes_requested` or `inconclusive` with the missing evidence. Approval with notes still counts.

Block on contradictions, uncovered requirements, claims contradicted by the repo, missing constraints, scope creep, wrong blocking edges, horizontal slices or tickets that cannot fit the work window. Acceptance must be runnable without a human, placeholder-free, with failure and happy paths. An alternative approach, taste or performance that does not break authority is a note. A wider mechanism or ticket requires approval by name.

Hand off only the reviewed version. Review later edits before handoff, within the two-round cap. At the cap, say the edit is unreviewed and ask before another round.

## Select and collect

Honor requested counts. The caller decides repairs. [Select independent reviewers](../references/selection.md) and [run the review](../references/reviewer.md). Continue with remaining reviewers. Report dropouts. Late answers are feedback only.

## Verify and judge findings

Apply [Decisions](../SKILL.md#decisions). Check each cited location and rerun focused commands before accepting findings. Use CI evidence for broad checks it covers. Pool common causes and note which reviewers found them or had findings dropped. Agreement is not proof. Block on correctness, real runtime/data-loss/security risk, conflict with authority, broken existing flows, earlier unresolved blockers, or unauthorized weakening of authority, ownership or isolation. Other findings are notes. Work no requirement needs is scope creep; necessary work outside scope requires approval, not an automatic blocker. If findings disagree on intended behavior, clarify the authority, never average them.

## Repeat or return the verdict

Stop once no blocker remains. Later rounds stay incremental, also after a rebase. With every verdict, name reviewers and models, rounds completed, blockers, dropped findings with reasons and open questions. State when none remain. Close reviewers unless the calling workflow needs them for a named later phase.
