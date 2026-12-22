# Bug fix

**Entry:** The assigned outcome corrects broken behavior. Load `diagnosing-bugs` and `tdd`.

1. Reproduce on the matching surface before forming a theory (`diagnosing-bugs`). Save the failing run outside the worktree, redacted per that skill.
2. A fix that widens the assigned scope (a cause outside it, or a contract, migration, auth or public API change that Design does not grant) is a tripwire under your role: report `blocked` with the evidence.
3. Write the failing test first when a cheap local test path exists (`tdd`). Commit it together with the fix so repository hooks stay green.
4. Rerun the original reproduction on the same surface. An inconclusive or other-surface result is not a pass.

**Stop:** Read `references/verify.md`. The report cites the failing and passing runs by path and quotes only their redacted key lines.
