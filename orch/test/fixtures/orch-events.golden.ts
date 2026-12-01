export const legacyDispatch = {
  id: "c-1",
  author: "o-golden",
  created_at: "2026-12-01T08:00:00Z",
  text: "event=dispatched agent=w-golden terminal=t-worker worktree=/tmp/golden checkout kind=pi result=working",
} as const;

export const reinstruction = {
  id: "c-2",
  author: "o-golden",
  created_at: "2026-12-01T08:01:00Z",
  text: `event=re-instructed receipt=golden-2:1:send:w-golden:verify agent=w-golden

Verify the fix.
Keep the checkout.`,
} as const;

export const replacementReport = {
  id: "c-3",
  author: "w-golden",
  created_at: "2026-12-01T08:02:00Z",
  // Report has no receipt; keep replaces first so older parsers recognize it, too.
  text: "event=report replaces=https://example.test/demo/pull/1 kind=pr-opened head=bbb333 pr=https://example.test/demo/pull/2",
} as const;
