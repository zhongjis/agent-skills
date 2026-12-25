import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll } from 'bun:test';
import type { Context } from './context.ts';
import type { OrchResult } from './orch-driver.ts';
import { actor, caller, decisionDb, decisionFixture } from './decision-db.ts';
import { agentPrograms, agentTools } from './agent-tools.ts';

export { actor, caller };
export type Snapshot = {address:string;name:string;cwd:string;state:string;status:{state:string;app?:string};labels:Record<string,string>;argv:string[];turn:number;parent?:string;screen?:string};
let baseTemplate: { readonly dir: string; readonly repo: string; readonly wt: string; readonly wtName: string } | undefined;
afterAll(() => {
  if (baseTemplate) rmSync(baseTemplate.dir, { recursive: true, force: true });
  baseTemplate = undefined;
});

// Shared by both tiers: tool scripts on disk (subprocess callers and launch checks look for the program file),
// a repo with a feature worktree, the session epic and the terminals.json/agent.log helpers.
function scene(db: Pick<ReturnType<typeof decisionFixture>, 'dir' | 'bin' | 'create' | 'bd'>) {
  const {dir,bin}=db;
  for(const name of agentPrograms) writeFileSync(join(bin,name),`#!${process.execPath}
import { agentTools } from ${JSON.stringify(new URL('./agent-tools.ts', import.meta.url).href)};
const { code, stdout, stderr } = agentTools(${JSON.stringify(dir)}).get(${JSON.stringify(name)})(process.argv.slice(2), { cwd: process.cwd(), env: process.env });
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
`,{mode:0o755});
  const repo=join(dir,'repo'), wt=join(dir,'checkout with spaces');
  const git=(cwd:string,...args:string[])=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-C',cwd,...args],{encoding:'utf8',env:{PATH:process.env['PATH'],HOME:dir,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  if (!baseTemplate) {
    const tdir = mkdtempSync(join(tmpdir(), 'orch-agent-repo-'));
    const trepo = join(tdir, 'repo'), twt = join(tdir, 'checkout with spaces');
    mkdirSync(trepo);
    git(trepo,'init','-qb','main');
    git(trepo,'config','core.fsync','none');
    git(trepo,'config','gc.auto','0');
    git(trepo,'commit','-qm','base','--allow-empty');
    git(trepo,'worktree','add','-qb','feature',twt);
    const wtName = basename(git(twt, 'rev-parse', '--absolute-git-dir'));
    baseTemplate = { dir: tdir, repo: trepo, wt: twt, wtName };
  }
  cpSync(baseTemplate.repo, repo, { recursive: true });
  cpSync(baseTemplate.wt, wt, { recursive: true });
  const realRepo = realpathSync(repo), realWt = realpathSync(wt);
  const admin = join(realRepo, '.git', 'worktrees', baseTemplate.wtName);
  writeFileSync(join(realWt, '.git'), `gitdir: ${admin}\n`);
  writeFileSync(join(admin, 'gitdir'), `${join(realWt, '.git')}\n`);
  const epic=db.create('Session',['--type','epic','--metadata',JSON.stringify({session:caller})]);
  const create=(name:string,design='Use $skill:review-a and $skill:verify and $skill:review-a')=>{
    const b=db.create(name,['--parent',epic,'--design',design,'--metadata',JSON.stringify({repo,worktree:wt,branch:'feature',base:'main@base',mode:'watch',delivery:'pr'})]);
    db.bd(['update',b,'--claim','--actor',name]);return b;
  };
  const terminal=(name:string,b:string,extra:Partial<Snapshot>={}):Snapshot=>({address:`addr-${name}`,name,cwd:wt,state:'live',status:{state:'idle',app:'pi'},labels:{orch:caller,'orch-context':'orch:worker'},argv:['env',`ORCH_BEAD=${b}`,`BEADS_ACTOR=${name}`,'pi'],turn:1,...extra});
  const owner=terminal('parent','',{address:caller,cwd:repo,labels:{space:'space-a'},status:{state:'working'}});
  const save=(...terms:readonly Snapshot[])=>writeFileSync(join(dir,'terminals.json'),JSON.stringify([owner,...terms]));
  save();
  const state=():Snapshot[]=>JSON.parse(readFileSync(join(dir,'terminals.json'),'utf8'));
  const calls=(cmd:string,prog='hc'):string[][]=>(existsSync(join(dir,'agent.log'))?readFileSync(join(dir,'agent.log'),'utf8'):'').split('\n').filter(Boolean).map(row=>JSON.parse(row)).filter((row:string[])=>row[0]===prog && row[1]===cmd);
  const input=(s:string)=>{const path=join(dir,'message');writeFileSync(path,s);return path;};
  return {repo,wt,git,epic,create,terminal,save,state,calls,input};
}

// Fake Compose reports physical OS paths, not the caller's symlink spelling.
function composeEnv(env:NodeJS.ProcessEnv):NodeJS.ProcessEnv {
  const compose = env['AGENT_COMPOSE'];
  return compose ? { ...env, AGENT_COMPOSE: realpathSync(compose) } : env;
}

/** Tier 2: subprocess CLI with agent tools on PATH and a real embedded bd. */
export function agentFixture(ctx: Context, options?: { readonly commandTimeout?: number }) {
  const db=decisionDb(ctx, options), {dir}=db, world=scene(db);
  const check=async(pending:Promise<OrchResult>,args:readonly string[],status:number)=>{
    const out=await pending;
    assert.equal(out.status,status,`${args.join(' ')}: ${out.stderr || out.stdout}`);
    return out;
  };
  const run=(args:readonly string[],env:NodeJS.ProcessEnv={},status=0)=>check(db.run(args,composeEnv(env)),args,status);
  // Same environment as decisionDb, from another working directory (a standalone caller's checkout).
  const runIn=(cwd:string,args:readonly string[],extra:NodeJS.ProcessEnv={},status=0)=>check(db.runIn(cwd,args,{AGENT_FIXTURE_DIR:dir,...extra}),args,status);
  return {...db,...world,run,runIn};
}

/**
 * Tier 1 twin of `agentFixture`: `await f.run(...)` runs orch in this process over the fake bd and the in-process
 * agent tools (`agent-tools.ts`, same terminals.json and agent.log). `{ real: true }` keeps a real bd (tier 2).
 */
export function agentHarness(ctx: Context, options?: { readonly real?: boolean }) {
  const db=decisionFixture(ctx, options), {dir}=db, world=scene(db);
  for(const [name,tool] of agentTools(dir)) db.tools.set(name,tool);
  if (!options?.real && !process.env['ORCH_TEST_BIN']) {
    // No fixture processes carry bead markers in tier 1. Acceptance runs the actual OS scan and signals.
    db.tools.set('python3', ([isolated, inline, _script, marker, ...rest]) => {
      assert.deepEqual([isolated, inline, rest.length], ['-I', '-c', 0]);
      assert.match(marker ?? '', /^ORCH_BEAD=\S+$/);
      return { code: 0, stdout: '', stderr: '' };
    });
  }
  const check=async(pending:Promise<OrchResult>,args:readonly string[],status:number)=>{
    const out=await pending;
    assert.equal(out.status,status,`${args.join(' ')}: ${out.stderr || out.stdout}`);
    return out;
  };
  const run=(args:readonly string[],env:NodeJS.ProcessEnv={},status=0)=>check(db.run(args,composeEnv(env)),args,status);
  // Same environment from another working directory (a standalone caller's checkout).
  const runIn=(cwd:string,args:readonly string[],extra:NodeJS.ProcessEnv={},status=0)=>check(db.runIn(cwd,args,{AGENT_FIXTURE_DIR:dir,...extra}),args,status);
  return {...db,...world,run,runIn};
}
