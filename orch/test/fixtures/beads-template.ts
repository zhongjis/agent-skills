import assert from 'node:assert/strict';
import { afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandTimeout } from './timeout.ts';

type Prefix = 'decision' | 'intake';
type Workspace = {
  readonly bd: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
};

const templates = new Map<Prefix, string>();
const roots = new Set<string>();

function removeTemplates() {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
  templates.clear();
}

// Bun's isolated parallel workers can exit without firing Node's exit event.
afterAll(removeTemplates);
process.once('exit', removeTemplates);

export function copyBeadsTemplate(prefix: Prefix, { bd, cwd, env }: Workspace): void {
  if (process.env['ORCH_TEST_TIER'] === '1') throw new Error('Real bd fixtures belong in bun run test:real');
  let project = templates.get(prefix);
  if (project === undefined) {
    const root = mkdtempSync(join(tmpdir(), `orch-beads-${prefix}-`));
    roots.add(root);
    const home = join(root, 'home');
    project = join(root, 'project');
    mkdirSync(home);
    mkdirSync(project);
    const templateEnv = {
      ...env, HOME: home, TMPDIR: root, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home,
      BEADS_DIR: join(project, '.beads'),
    };
    const run = (program: string, args: readonly string[]) => {
      const out = spawnSync(program, args, { cwd: project, env: templateEnv, encoding: 'utf8', timeout: commandTimeout });
      assert.ifError(out.error);
      assert.equal(out.status, 0, out.stderr || out.stdout);
    };
    if (prefix === 'intake') run('git', ['init', '-q']);
    run(bd, ['init', '--prefix', prefix, '--skip-hooks', '--skip-agents', '--non-interactive']);
    templates.set(prefix, project);
  }
  // Include the Git commit and local beads.role that bd init writes for intake, but not its gate lock.
  for (const file of readdirSync(project)) {
    if (file !== '.beads.gate.lock') cpSync(join(project, file), join(cwd, file), { recursive: true });
  }
}
