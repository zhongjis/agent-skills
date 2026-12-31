---
name: to-tickets
description: Break a plan, spec, or the current conversation into a set of tracer-bullet tickets, each declaring its blocking edges, published to the configured tracker (edges as text in one file per ticket locally, or native blocking links on a real tracker).
disable-model-invocation: true
---

# To Tickets

Break a plan, spec, or conversation into a set of **tickets**: tracer-bullet vertical slices, each declaring the tickets that **block** it.

Resolve the issue tracker and triage labels from the user’s instructions and project context. Ask only for missing details needed to publish.

## Process

### 1. Gather context

Work from whatever is already in the conversation context. If the user passes a reference (a spec path, an issue number or URL) as an argument, fetch it and read its full body and comments.

### 2. Explore the codebase

If you have not already explored the codebase, do so to understand the current state of the code. When a ticket moves storage or ownership, this is required: list what it drops, every caller outside the moved module, and which tests retire or move. A move that crosses services is a **wide refactor**; sequence it expand–contract (see step 3). Ticket titles and descriptions should use the project's domain glossary vocabulary, and respect ADRs in the area you're touching.

Look for opportunities to prefactor the code to make the implementation easier. "Make the change easy, then make the easy change."

### 3. Draft vertical slices

Break the work into **tracer bullet** tickets.

<vertical-slice-rules>

- Each slice cuts a narrow but COMPLETE path through every layer (schema, API, UI, tests): vertical, NOT a horizontal slice of one layer
- A completed slice is demoable or verifiable on its own
- Each slice passes the **size test** below
- A measurement or a decision deferred to later is a note in the spec, not a ticket
- Any prefactoring should be done first
- When the spec carries a visual target (a mock, design or screenshot), every ticket that changes UI gets the criterion "matches <view> of <target> at <widths and themes>, shown by before/after screenshots" plus the target's path; a prefactor that builds visual components renders them against the target too

</vertical-slice-rules>

**Size test.** The right size is one result that can be checked on its own, delivered in one PR.

- **Too big, split it:** it needs several PRs, it holds two results that could be checked separately, or you cannot list what it touches.
- **Too small, merge it:** it only makes sense together with a neighbor, or it changes only a few lines. Merge it into the ticket it is closest to; when none is related, put several small fixes in one maintenance ticket, which may hold separate results. Every PR pays a fixed cost in CI, review and deploy. Urgent fixes and risky live operations may stand alone.

Measure by counting in the code: the modules, callers, routes and tests the ticket must change, including the ones it removes. Check the last ticket as carefully as the first, because leftover work collects there.

Give each ticket its **blocking edges**: the other tickets that must complete before it can start. A ticket with no blockers can start immediately.

**Wide refactors are the exception to vertical slicing.** A **wide refactor** is one mechanical change (rename a column, retype a shared symbol) whose **blast radius** fans across the whole codebase, so a single edit breaks thousands of call sites at once and no vertical slice can land green. Don't force it into a tracer bullet; sequence it as **expand–contract**. First expand: add the new form beside the old so nothing breaks. Then migrate the call sites over in batches sized by blast radius (per package, per directory), each batch its own ticket blocked by the expand, keeping CI green batch to batch because the old form still exists. Finally contract: delete the old form once no caller remains, in a ticket blocked by every migrate batch. When even the batches can't stay green alone, keep the sequence but let them share an integration branch that all block a final integrate-and-verify ticket; green is promised only there.

### 4. Quiz the user

Present the proposed breakdown as a numbered list. For each ticket, show:

- **Title**: short descriptive name
- **Blocked by**: which other tickets (if any) must complete first
- **What it delivers**: the end-to-end behaviour this ticket makes work
- **Size**: the counts from the size test

Ask the user:

- Does the granularity feel right? (too coarse / too fine) When the user asks to merge tickets, give the merged ticket's counts before agreeing, and name any merge that fails the size test.
- Are the blocking edges correct: does each ticket only depend on tickets that genuinely gate it?
- Should any tickets be merged or split further?

Iterate until the user approves the breakdown.

### 5. Publish the tickets to the configured tracker

Publish the approved tickets to the authorized tracker. Represent blocking relationships according to the tracker type.

- **Local files** → write one file per ticket under `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01` in dependency order (blockers first). Each file's "Blocked by" lists the numbers/titles it depends on. One ticket per file, never a single combined file.
- **A real issue tracker (GitHub, Linear, …)** → publish one issue per ticket in dependency order (blockers first) so each ticket's blocking edges can reference real identifiers. Use the platform's native blocking relationship where it has one; otherwise set each ticket's "Blocked by" to the blocking issues. If the source was an existing issue, make each ticket its sub-issue (tracker doc's operation). Apply the `ready-for-agent` triage label unless instructed otherwise; the tickets are agent-grabbable by construction.

Work the **frontier**: any ticket whose blockers are all done. For a purely linear chain that means top to bottom.

Do NOT close or modify any parent issue.

Both forms use this template. A reader who was not in the discussion must understand the summary; the sections below it hold what the implementing agent needs. Say what must be true and why. How to build it belongs to the implementer. Leave out a section that would be empty.

<ticket-template>

# <Ticket title>

## Summary

Two or three plain sentences: what changes for whom, and why now.

## Scope

- What this ticket delivers, as end-to-end behavior rather than a list of layers

## Out of scope

- Nearby work a reader might expect here, with the ticket that owns it if there is one

## Acceptance criteria

- [ ] An observable result an agent can check, covering the main failure as well as the success case

## Constraints and decisions

- Agreed decisions the implementer must keep, with a link to the source

## Accepted trade-offs

- Known limits the user accepted, so nobody builds for them
- Transitional code: what this ticket rewires that a later ticket deletes, and its agreed **seams** (one seam test per caller)

## Dependencies

- Parent: the source issue, if there is one
- Blocked by: each blocking ticket, or "None (can start immediately)". Omit when the tracker holds native blocking links.

## Estimated size

The counts from the size test.

</ticket-template>

A local file also carries `**Status:** ready-for-agent` under its title and is numbered `# <NN>: <Ticket title>`.

Avoid specific file paths or code snippets: they go stale fast. Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits.
