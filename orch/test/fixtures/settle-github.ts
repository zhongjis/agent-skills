import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'bun:test';
import type { ToolFake } from '../../src/exec.ts';
import { ghTool, type Github } from './settle-gh-tool.ts';
import { actor, type agentFixture, type agentHarness } from './agent.ts';

export const url = 'https://github.com/fixture/target/pull/7';

// Either tier's agent fixture; `tools` (agentHarness) also gets the in-process gh.
type Host = Pick<ReturnType<typeof agentFixture>, 'dir' | 'bin' | 'repo' | 'wt' | 'git' | 'bd'> & { readonly tools?: Map<string, ToolFake> };

/** Seed the persisted dispatch binding for fixtures that start from a claimed task. */
export function bindFixtureCheckout(f: Host, bead: string) {
  const identity = randomUUID();
  writeFileSync(join(f.git(f.wt, 'rev-parse', '--absolute-git-dir'), 'orch-checkout-identity'), `${bead} ${identity}`);
  f.bd(['update', bead, '--set-metadata', `checkout_identity=${identity}`]);
}

let seededOrigin: string | undefined;
afterAll(() => {
  if (seededOrigin) rmSync(seededOrigin, { recursive: true, force: true });
  seededOrigin = undefined;
});

export function github(f: Host, seed = false) {
  const remote = join(f.dir,'origin.git');
  if (seed && seededOrigin) cpSync(join(seededOrigin, 'remote'), remote, { recursive: true });
  else { mkdirSync(remote); f.git(remote,'init','--bare','-q'); }
  const source = 'git@github.com:fixture/target.git';
  f.git(f.repo,'remote','add','origin',source);
  // Real upload/receive-pack against a bare repo; keep the origin identity and push URL intact.
  const ssh = join(f.bin,'fixture-ssh');
  const shell = Bun.which('bash');
  assert.ok(shell);
  writeFileSync(ssh, `#!${shell}
for command do :; done
case "$command" in
  "git-upload-pack 'fixture/target.git'") exec git-upload-pack '${remote.replaceAll("'", "'\\''")}' ;;
  "git-receive-pack 'fixture/target.git'") exec git-receive-pack '${remote.replaceAll("'", "'\\''")}' ;;
  *) exit 1 ;;
esac
`,{mode:0o755});
  f.git(f.repo,'config','core.sshCommand',`'${ssh}'`);
  if (seed) {
    // Reap starts every case with the same published main and feature, copied before any case mutates them.
    const tracking = join(f.repo, '.git', 'refs', 'remotes');
    if (seededOrigin) cpSync(join(seededOrigin, 'tracking'), tracking, { recursive: true });
    else {
      f.git(f.repo, 'push', '-q', 'origin', 'main', 'feature');
      seededOrigin = mkdtempSync(join(tmpdir(), 'orch-seeded-origin-'));
      cpSync(remote, join(seededOrigin, 'remote'), { recursive: true });
      cpSync(tracking, join(seededOrigin, 'tracking'), { recursive: true });
    }
  }
  const db: Github = {prs:{}};
  const file = join(f.dir,'github.json');
  const save = () => writeFileSync(file,JSON.stringify(db)); save();
  writeFileSync(join(f.bin,'gh'),`#!${process.execPath}
import { ghTool } from ${JSON.stringify(new URL('./settle-gh-tool.ts', import.meta.url).href)};
const args = process.argv.slice(2);
const { code, stdout, stderr } = ghTool(${JSON.stringify(file)}, ${JSON.stringify(realpathSync(f.repo))}, ${JSON.stringify(remote)})(args, { cwd: process.cwd(), env: process.env });
if (code === 0 && args[0] === 'pr' && args[1] === 'view' && process.env.SETTLE_INTERRUPT === '1') {
  process.kill(process.ppid, 'SIGTERM');
  // Keep the request in flight until the CLI drains the cancelled process group.
  setInterval(() => {}, 60_000);
} else {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
`,{mode:0o755});
  f.tools?.set('gh', ghTool(file, realpathSync(f.repo), remote));
  return {remote,source,db,save};
}

export async function setupSettlement<F extends ReturnType<typeof agentFixture> | ReturnType<typeof agentHarness>>(f: F, { pr = true } = {}) {
  const name = 'w-topic', bead = f.create(name);
  bindFixtureCheckout(f, bead);
  const host = github(f);
  f.git(f.repo, 'push', '-q', 'origin', 'main');
  writeFileSync(join(f.wt, 'feature.txt'), 'feature');
  f.git(f.wt, 'add', 'feature.txt'); f.git(f.wt, 'commit', '-qm', 'feature');
  const tip = f.git(f.wt, 'rev-parse', 'HEAD');
  f.git(f.wt, 'push', '-q', 'origin', 'feature');
  f.bd(['comments', 'add', bead, `event=dispatched agent=${name} terminal=addr-${name} kind=pi result=working`, '--actor', actor]);
  const term = f.terminal(name, bead); f.save(term);
  const prState = {url,state:'OPEN',headRefOid:tip,baseRefName:'main',mergeCommit:{oid:tip}};
  host.db.prs[url] = prState; host.save();
  const report = f.input('Opened the PR; checks passed.');
  const worker = { HC_TERMINAL_ID: term.address, BEADS_ACTOR: name, ORCH_BEAD: bead };
  await f.run(['worker', 'report', ...(pr ? ['--kind', 'pr-opened', '--pr', url] : ['--kind', 'done']), '--head', tip, '--file', report], worker);
  const squash = () => {
    f.git(f.repo, 'merge', '-q', '--squash', 'feature'); f.git(f.repo, 'commit', '-qm', 'feature (#7)');
    const sha = f.git(f.repo, 'rev-parse', 'HEAD'); f.git(f.repo, 'push', '-q', 'origin', 'main');
    Object.assign(prState, { state: 'MERGED', mergeCommit:{oid:sha} }); host.save();
    return sha;
  };
  const status = () => (JSON.parse(f.bd(['show', bead, '--json'])) as { status: string }[])[0]?.status;
  const upstream = (branch: string) => f.git(f.repo, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`).length > 0;
  return { ...f, host, prState, name, bead, tip, squash, status, upstream };
}
