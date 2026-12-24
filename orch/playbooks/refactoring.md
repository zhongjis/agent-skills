# Refactoring

**Entry:** The assigned outcome changes structure, not behavior. Load `refactor`; use `codebase-design` for the target shape.

1. Pin current behavior before moving structure: a characterization test, snapshot or equivalence check. Type check and lint are not a pin.
2. Follow `refactor` for steps and commit order. `references/verify.md` sets the required checks and how to handle failures already on the base.
3. Migrate callers and delete the old API in the same change, unless Design names a transitional seam.
4. A needed behavior change is a tripwire: report `blocked` and name it. A bug already on the base becomes a follow-up. A regression this refactor caused is fixed here.

**Stop:** Read `references/verify.md`. The report names the pin and the equivalence evidence.
