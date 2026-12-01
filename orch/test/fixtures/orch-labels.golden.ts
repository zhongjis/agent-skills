export const terminalLabels = [
  {
    layout: "legacy script paths",
    orchestrator: { "orch-context": "/skills/orchestrate-host/scripts/compact-context.sh" },
    worker: {
      "orch-context": "/skills/orchestrate-host/scripts/worker-context.sh",
      orch: "t-orchestrator",
      "orch.in": "1796112060000:re-instructed",
    },
  },
  {
    layout: "orch role markers",
    orchestrator: { "orch-context": "orch:orchestrator" },
    worker: {
      "orch-context": "orch:worker",
      orch: "t-orchestrator",
      "orch.in": "1796112060000:re-instructed",
      "orch.receipt": "golden-2:1:start:w-golden:dispatch",
    },
  },
] as const;
