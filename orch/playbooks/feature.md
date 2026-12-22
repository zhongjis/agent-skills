# Feature

**Entry:** The assigned outcome adds behavior. Load `programming` and `tdd`; use `codebase-design` when the change crosses a module boundary.

1. Trace the affected subsystem and sketch the shape (types, signatures, seams) before code.
2. Build test-first in small verified commits (`tdd`).
3. For a regression in changed code, switch to `bug-fix.md` when the fix stays inside your role's scope; otherwise it is a tripwire.
4. Verify on the matching real surface. An inconclusive or other-surface result is not a pass.

**Stop:** Read `references/verify.md`. The report names the chosen shape and the open decisions.
