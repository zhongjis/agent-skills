import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commandTimeout } from './timeout.ts';
import { actor, caller, decisionDb } from './decision-db.ts';

export { actor, caller };
export type Snapshot = {address:string;name:string;cwd:string;state:string;status:{state:string;app?:string};labels:Record<string,string>;argv:string[];turn:number;parent?:string;screen?:string};
export function agentFixture(t: TestContext, options?: { readonly commandTimeout?: number }) {
  const db=decisionDb(t, options), {dir,bin}=db;
  const mock=readFileSync(new URL('./agent-tools.mjs',import.meta.url),'utf8');
  for(const name of ['hc','pi','claude','agy','copilot','codex','agent-browser','ss','docker','lsof','pgrep','herdr-app']) writeFileSync(join(bin,name),`#!${process.execPath}\n${mock}`,{mode:0o755});
  const repo=join(dir,'repo'), wt=join(dir,'checkout with spaces');
  const git=(cwd:string,...args:string[])=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-C',cwd,...args],{encoding:'utf8',env:{PATH:process.env['PATH'],HOME:dir,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  mkdirSync(repo);git(repo,'init','-qb','main');git(repo,'commit','-qm','base','--allow-empty');git(repo,'worktree','add','-qb','feature',wt);
  const epic=db.create('Session',['--type','epic','--metadata',JSON.stringify({session:caller})]);
  const create=(name:string,design='Use $skill:review-a and $skill:verify and $skill:review-a')=>{
    const b=db.create(name,['--parent',epic,'--design',design,'--metadata',JSON.stringify({repo,worktree:wt,branch:'feature',base:'main@base'})]);
    db.bd(['update',b,'--claim','--actor',name]);return b;
  };
  const terminal=(name:string,b:string,extra:Partial<Snapshot>={}):Snapshot=>({address:`addr-${name}`,name,cwd:wt,state:'live',status:{state:'idle',app:'pi'},labels:{orch:caller,'orch-context':'orch:worker'},argv:['env',`ORCH_BEAD=${b}`,`BEADS_ACTOR=${name}`,'pi'],turn:1,...extra});
  const owner=terminal('parent','',{address:caller,cwd:repo,labels:{space:'space-a'},status:{state:'working'}});
  const save=(...terms:readonly Snapshot[])=>writeFileSync(join(dir,'terminals.json'),JSON.stringify([owner,...terms]));
  save();
  const state=():Snapshot[]=>JSON.parse(readFileSync(join(dir,'terminals.json'),'utf8'));
  const calls=(cmd:string,prog='hc'):string[][]=>(existsSync(join(dir,'agent.log'))?readFileSync(join(dir,'agent.log'),'utf8'):'').split('\n').filter(Boolean).map(row=>JSON.parse(row)).filter((row:string[])=>row[0]===prog && row[1]===cmd);
  const input=(s:string)=>{const path=join(dir,'message');writeFileSync(path,s);return path;};
  const run=(args:readonly string[],env:NodeJS.ProcessEnv={},status=0)=>{
    // Fake Compose reports physical OS paths, not the caller's symlink spelling.
    const compose = env['AGENT_COMPOSE'];
    const resources = compose ? { ...env, AGENT_COMPOSE: realpathSync(compose) } : env;
    const out=db.run(args,resources);
    assert.equal(out.status,status,`${args.join(' ')}: ${out.stderr || out.stdout}`);
    return out;
  };
  // Same environment as decisionDb, from another working directory (a standalone caller's checkout).
  const runIn=(cwd:string,args:readonly string[],extra:NodeJS.ProcessEnv={},status=0)=>{
    const home=join(dir,'home');
    const env={HOME:home,PATH:`${bin}:${process.env['PATH'] ?? ''}`,TMPDIR:dir,XDG_CONFIG_HOME:home,XDG_DATA_HOME:home,BEADS_DIR:join(dir,'.beads'),BEADS_ACTOR:'fixture',
      BEADS_DOLT_AUTO_COMMIT:'off',HC_TERMINAL_ID:caller,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',ORCH_STATE_DIR:join(dir,'state'),AGENT_FIXTURE_DIR:dir,...extra};
    const out=spawnSync(process.execPath,[fileURLToPath(new URL('../../src/cli.ts',import.meta.url)),...args],{cwd,env,encoding:'utf8',timeout:commandTimeout});
    assert.ifError(out.error);
    assert.equal(out.status,status,`${args.join(' ')}: ${out.stderr || out.stdout}`);
    return out;
  };
  return {...db,repo,wt,git,epic,create,terminal,save,state,calls,input,run,runIn};
}
