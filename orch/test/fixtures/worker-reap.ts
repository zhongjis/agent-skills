import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './context.ts';
import { agentHarness, actor } from './agent.ts';
import { bindFixtureCheckout, github, url } from './settle-github.ts';

function hasRef(gitDir: string, branch: string): boolean {
  if (existsSync(join(gitDir, 'refs', 'heads', branch))) return true;
  const packed = join(gitDir, 'packed-refs');
  return existsSync(packed) && readFileSync(packed, 'utf8').includes(` refs/heads/${branch}\n`);
}

export function setup(ctx:Context, { real = false } = {}) {
  const f=agentHarness(ctx, { real }),name='w-topic',b=f.create(name),host=github(f, true), {remote}=host;
  bindFixtureCheckout(f, b);
  const args=['task', 'reap',b,'--full','feature'];
  const close=()=>f.bd(['close',b,'--actor',name]);
  const comment=(s:string,author=actor)=>f.bd(['comments','add',b,s,'--actor',author]);
  const set=(k:string,v:string)=>f.bd(['update',b,'--set-metadata',`${k}=${v}`]);
  const merged = (sha = f.git(f.repo, 'rev-parse', 'main'), target = 'main') => {
    set('target', target);
    set('prs', JSON.stringify([url]));
    host.db.prs[url] = { url, state: 'MERGED', baseRefName: target, headRefOid: f.git(f.repo, 'rev-parse', 'feature'), mergeCommit: { oid: sha } };
    host.save();
  };
  const local=(name:string)=>hasRef(join(f.repo, '.git'), name);
  const upstream=(name:string)=>hasRef(remote, name);
  return {...f,b,name,args,close,comment,set,merged,local,upstream,remote};
}
