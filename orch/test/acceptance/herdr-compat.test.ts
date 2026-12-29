import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { testContext } from '../fixtures/context.ts';
import { test } from 'bun:test';
import { agentFixture } from "../fixtures/agent.ts";

const modsDir = process.env["HERDR_MODS_DIR"];
const required = process.env["ORCH_REQUIRE_MODS"] === "1";

const modsUrl = (file: string) => {
  assert.ok(modsDir, "HERDR_MODS_DIR must point to herdr-app/mods when ORCH_REQUIRE_MODS=1");
  return pathToFileURL(resolve(modsDir, file)).href;
};
const consumerSkip = !required && !modsDir;

test.skipIf(consumerSkip)("modern revive consumes the replacement address returned by the CLI", async () => {
  const ctx = testContext();
  const { revive } = await import(modsUrl("shared/revive.js"));
  const f = agentFixture(ctx), name = "w-modern", task = f.create(name);
  const term = f.terminal(name, task, { state: "finished" });
  f.save({ ...term, labels: { ...term.labels, resume: "pi --session fixture" } });
  const calls: Array<readonly string[]> = [];
  const legacy = process.env["HERDR_MODS_STAGE"] !== "v3";
  const result: unknown = await revive(term.address, {
    hc: async (args: readonly string[]) => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify(term), stderr: "" };
    },
    exec: async (file: string, args: readonly string[]) => {
      if (file === "/usr/bin/env") return { code: 0, stdout: "PATH=/fixture/bin\nHOME=/fixture\nUSER=fixture\n" };
      if (file === "test") return { code: args[1] === "/fixture/bin/orch" ? 0 : 1 };
      assert.equal(file, "/fixture/bin/orch");
      const explicit = ["agent", "revive", term.address, "--json"];
      assert.deepEqual(args, legacy ? explicit.slice(0, -1) : explicit);
      const out = await f.run(args);
      return { code: out.status, stdout: out.stdout, stderr: out.stderr };
    },
    parentLive: () => true,
  });
  const next = f.state().find((item) => item.name === name);
  assert.ok(next && next.address !== term.address && next.state === "live");
  // The pinned client predates explicit format selection. It loses the address after a successful launch.
  assert.deepEqual(result, legacy ? { ok: false, error: "orch revive gave no address." } : { ok: true, address: next.address });
  assert.deepEqual(calls, [["get", term.address, "--json"]]);
});
