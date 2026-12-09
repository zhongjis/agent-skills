import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './context.ts';
import { agentHarness, actor } from './agent.ts';
import { bindFixtureCheckout, github } from './settle-github.ts';

function hasRef(gitDir: string, branch: string): boolean {
  if (existsSync(join(gitDir, 'refs', 'heads', branch))) return true;
  const packed = join(gitDir, 'packed-refs');
  return existsSync(packed) && readFileSync(packed, 'utf8').includes(` refs/heads/${branch}\n`);
}

export function setup(ctx:Context, { bind = true, real = false } = {}) {
  const f=agentHarness(ctx, { real }),name='w-topic',b=f.create(name),{remote}=github(f, true);
  if (bind) bindFixtureCheckout(f, b);
  const args=['worker','reap',b,'--full','feature'];
  const close=()=>f.bd(['close',b,'--actor',name]);
  const comment=(s:string,author=actor)=>f.bd(['comments','add',b,s,'--actor',author]);
  const set=(k:string,v:string)=>f.bd(['update',b,'--set-metadata',`${k}=${v}`]);
  const local=(name:string)=>hasRef(join(f.repo, '.git'), name);
  const upstream=(name:string)=>hasRef(remote, name);
  return {...f,b,name,args,close,comment,set,local,upstream,remote};
}
