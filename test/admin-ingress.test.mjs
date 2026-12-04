import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHandler } from '../src/index';
import { editWebhookPayload } from '../src/discord-rest';
import { SQLiteD1 } from './sqlite-d1.mjs';
const dbs=[];
afterEach(()=>{for(const db of dbs.splice(0))db.close();vi.restoreAllMocks();});
const post=data=>new Request('https://worker.test/',{method:'POST',body:JSON.stringify(data)});
const command=(name='moderate')=>({id:'111',application_id:'444',token:'interaction-token',type:2,guild_id:'333',member:{user:{id:'101'}},data:{name,options:name==='moderate'?[{name:'kick',options:[{name:'user',value:'303'}]}]:[{name:'action',value:'status'}]}});
function fixture(){
 const db=new SQLiteD1();dbs.push(db);const tasks=[],calls=[];
 const env={BOT_OWNER_IDS:'101',LLM_USAGE_DB:db,DISCORD_BOT_TOKEN:'fixture-token',LLM_QUEUE:{send:vi.fn()},LLM_API_KEY:'fixture',LLM_MODEL:'fixture-model',SAFETY_MODEL:'fixture-guard'};
 const ctx={waitUntil:p=>tasks.push(p)};
 const fetcher=vi.fn(async(url,opt)=>{const path=new URL(url).pathname.replace('/api/v10','');calls.push({path,...opt});
  if(path.startsWith('/webhooks/'))return new Response(null,{status:204});
  if(opt.method!=='GET')return new Response(null,{status:204});
  const members={'101':{user:{id:'101'},roles:['11']},'42':{user:{id:'42'},roles:['22']},'303':{user:{id:'303'},roles:['33']}};
  const value=path==='/users/@me'?{id:'42'}:path==='/guilds/333'?{id:'333',owner_id:'999'}:path==='/guilds/333/roles'?[{id:'333',position:0,permissions:'0'},{id:'11',position:10,permissions:'8'},{id:'22',position:20,permissions:'8'},{id:'33',position:1,permissions:'0'}]:path==='/guilds/333/auto-moderation/rules'?[]:path.startsWith('/guilds/333/members/')?members[path.split('/').at(-1)]:undefined;
  return Response.json(value??{}, {status:value?200:404});
 });
 return {env,ctx,tasks,calls,fetcher,db};
}
const mutations=f=>f.calls.filter(x=>x.method!=='GET'&&!x.path.startsWith('/webhooks/'));
describe('admin interaction ingress and deferred delivery',()=>{
 it.each(['moderate','automod'])('ACKs %s privately before slow permission REST completes',async name=>{
  const f=fixture();let unblock;const block=new Promise(r=>unblock=r),fetcher=vi.fn(async(...args)=>{await block;return f.fetcher(...args);});
  const h=createHandler({verify:async()=>true,fetch:fetcher});
  const response=await h(post(command(name)),f.env,f.ctx);
  expect(await response.json()).toEqual({type:5,data:{flags:64}});expect(f.tasks).toHaveLength(1);expect(f.calls).toHaveLength(0);
  unblock();await Promise.all(f.tasks);expect(f.calls.at(-1)).toMatchObject({method:'PATCH',path:'/webhooks/444/interaction-token/messages/@original'});
  const reply=JSON.parse(f.calls.at(-1).body);expect(reply.allowed_mentions).toEqual({parse:[]});expect(reply.flags).toBeUndefined();
  expect(mutations(f)).toHaveLength(0);expect(f.env.LLM_QUEUE.send).not.toHaveBeenCalled();expect(f.db.sqlite.prepare('SELECT COUNT(*) n FROM ai_jobs').get().n).toBe(0);
 });
 it('routes confirm once and never repeats mutation when deferred reply delivery fails',async()=>{
  const f=fixture(),h=createHandler({verify:async()=>true,fetch:f.fetcher});
  await h(post(command()),f.env,f.ctx);await Promise.all(f.tasks.splice(0));
  const preview=JSON.parse(f.calls.at(-1).body),confirm={...command(),type:3,data:{custom_id:preview.components[0].components[0].custom_id}};
  const delivery=vi.fn(async(url,opt)=>url.includes('/webhooks/')?new Response(null,{status:500}):f.fetcher(url,opt));
  const log=vi.spyOn(console,'error').mockImplementation(()=>{}),confirmHandler=createHandler({verify:async()=>true,fetch:delivery});
  await confirmHandler(post(confirm),f.env,f.ctx);await Promise.all(f.tasks.splice(0));
  await confirmHandler(post(confirm),f.env,f.ctx);await Promise.all(f.tasks.splice(0));
  expect(mutations(f)).toHaveLength(1);expect(f.db.sqlite.prepare('SELECT status FROM bot_admin_actions').get().status).toBe('completed');
  expect(log).toHaveBeenCalledWith(JSON.stringify({component:'discord-admin',category:'response_delivery_unavailable'}));expect(JSON.stringify(log.mock.calls)).not.toContain('interaction-token');
 });
 it.each(['moderate','automod'])('blocks %s in DM even for bot owner',async name=>{const f=fixture(),c=command(name);delete c.guild_id;delete c.member;c.user={id:'101'};const r=await createHandler({verify:async()=>true,fetch:f.fetcher})(post(c),f.env,f.ctx);expect((await r.json()).data.content).toContain('không dùng qua DM');expect(f.tasks).toHaveLength(0);expect(f.calls).toHaveLength(0);});
 it('blocks contradictory member/user identity before REST',async()=>{const f=fixture(),c=command();c.user={id:'101'};const r=await createHandler({verify:async()=>true,fetch:f.fetcher})(post(c),f.env,f.ctx);expect((await r.json()).data.content).toContain('không dùng qua DM');expect(f.calls).toHaveLength(0);});
 it('does not route unauthenticated commands',async()=>{const f=fixture();expect((await createHandler({verify:async()=>false,fetch:f.fetcher})(post(command()),f.env,f.ctx)).status).toBe(401);expect(f.tasks).toHaveLength(0);expect(f.calls).toHaveLength(0);});
 it.each(['application_id','token'])('requires valid %s before deferral',async field=>{const f=fixture(),c=command();c[field]='';expect((await createHandler({verify:async()=>true,fetch:f.fetcher})(post(c),f.env,f.ctx)).status).toBe(400);expect(f.tasks).toHaveLength(0);});
 it('opens keywords modal immediately with no Discord network request',async()=>{const f=fixture(),c={...command('automod'),type:3,data:{custom_id:'automod:keywords'}};const r=await createHandler({verify:async()=>true,fetch:f.fetcher})(post(c),f.env,f.ctx);expect((await r.json()).type).toBe(9);expect(f.tasks).toHaveLength(0);expect(f.calls).toHaveLength(0);});
 it('fails closed when modal owner role lookup fails',async()=>{const f=fixture();f.env.BOT_OWNER_IDS='999';f.env.LLM_USAGE_DB={prepare(){throw new Error('private-database-content');}};const c={...command('automod'),type:3,data:{custom_id:'automod:keywords'}};const r=await createHandler({verify:async()=>true,fetch:f.fetcher})(post(c),f.env,f.ctx);const body=await r.json();expect(body.type).toBe(4);expect(body.data.content).not.toContain('private-database-content');expect(f.calls).toHaveLength(0);});
 it.each(['bot_admin_actions','bot_guild_audit','bot_panel_confirmations'])('readiness rejects missing %s migration',async table=>{const f=fixture();f.db.sqlite.exec(`DROP TABLE ${table}`);expect((await createHandler()(new Request('https://worker.test/ready'),f.env,f.ctx)).status).toBe(503);});
 it.each(['short', 'LONG_RANDOM_'+'x'.repeat(64)])('readiness rejects configured weak Gateway key',async secret=>{const f=fixture();f.env.GATEWAY_SHARED_SECRET=secret;expect((await createHandler()(new Request('https://worker.test/ready'),f.env,f.ctx)).status).toBe(503);});
 it('readiness accepts migrated admin and panel schemas',async()=>{const f=fixture();expect((await createHandler()(new Request('https://worker.test/ready'),f.env,f.ctx)).status).toBe(200);});
});
describe('admin webhook response boundary',()=>{
 it('encodes interaction token, strips flags, disables mentions, and prevents redirects',async()=>{const fetcher=vi.fn(async()=>new Response(null,{status:204}));await editWebhookPayload('444','token/path',{flags:64,content:'@everyone',allowed_mentions:{parse:['everyone']}},fetcher);const [url,opt]=fetcher.mock.calls[0];expect(url).toContain('/token%2Fpath/messages/@original');expect(opt.redirect).toBe('error');expect(opt.signal).toBeInstanceOf(AbortSignal);expect(JSON.parse(opt.body)).toEqual({content:'@everyone',allowed_mentions:{parse:[]}});});
 it('rejects invalid targets and HTTP failures without echoing body',async()=>{const fetcher=vi.fn(async()=>new Response('private-key',{status:429}));await expect(editWebhookPayload('x','token',{},fetcher)).rejects.toThrow('Invalid');expect(fetcher).not.toHaveBeenCalled();await expect(editWebhookPayload('444','token',{},fetcher)).rejects.toThrow('Discord HTTP 429');expect(fetcher).toHaveBeenCalledTimes(1);});
});
