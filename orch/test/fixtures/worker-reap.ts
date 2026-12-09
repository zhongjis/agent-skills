import type { Context } from './context.ts';
import { agentHarness, actor } from './agent.ts';
import { bindFixtureCheckout, github } from './settle-github.ts';

export function setup(ctx:Context, { bind = true, real = false } = {}) {
  const f=agentHarness(ctx, { real }),name='w-topic',b=f.create(name),{remote}=github(f, true);
  if (bind) bindFixtureCheckout(f, b);
  const args=['worker','reap',b,'--full','feature'];
  const close=()=>f.bd(['close',b,'--actor',name]);
  const comment=(s:string,author=actor)=>f.bd(['comments','add',b,s,'--actor',author]);
  const set=(k:string,v:string)=>f.bd(['update',b,'--set-metadata',`${k}=${v}`]);
  const local=(name:string)=>f.git(f.repo,'branch','--list',name).length>0;
  const upstream=(name:string)=>f.git(f.repo,'ls-remote','--heads','origin',`refs/heads/${name}`).length>0;
  return {...f,b,name,args,close,comment,set,local,upstream,remote};
}
