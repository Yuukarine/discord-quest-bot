import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversations, conversationKey, MEMORY_TTL_MS, MAX_HISTORY_BYTES } from '../src/conversations';
import { createHandler } from '../src/index';
import worker from '../src/index';
import { handleLLMQueueMessage, AI_PAUSED, MEMORY_CHANGED } from '../src/llm-queue';
import { RequestBudget } from '../src/request-budget';
import { commandDefinitions } from '../scripts/register-commands.mjs';
import { SQLiteD1 } from './sqlite-d1.mjs';
const dbs=[];afterEach(()=>{dbs.splice(0).forEach(db=>db.close());vi.restoreAllMocks();});
const ctx={waitUntil(){}};
const interaction=(name='ask',user='555',channel='444',guild='333')=>({id:'111',type:2,application_id:'222',token:'fixture-webhook',...(guild?{guild_id:guild,member:{user:{id:user},permissions:'8'}}:{user:{id:user}}),channel_id:channel,data:{name,options:name==='ask'?[{name:'prompt',value:'hello'}]:[]}});
const post=data=>new Request('https://worker.test/',{method:'POST',body:JSON.stringify(data)});
async function setup(){
 const db=new SQLiteD1();dbs.push(db);
 const env={LLM_USAGE_DB:db,LLM_QUEUE:{send:vi.fn()},BOT_OWNER_IDS:'101',DISCORD_BOT_TOKEN:'fixture-discord',LLM_API_KEY:'fixture-secret-key',LLM_MODEL:'answer',SAFETY_MODEL:'guard'};
 const h=createHandler({verify:async()=>true});const store=new Conversations(db),budget=new RequestBudget(db);
 const context={guildId:'333',channelId:'444',userId:'555',isDM:false};
 const key=await conversationKey(context);
 const enable=async()=>{db.sqlite.prepare("INSERT OR REPLACE INTO bot_ai_settings(scope_id,memory_enabled) VALUES ('333',1)").run();await store.setEnabled(key,true);return store.binding(context,true);};
 const call=async data=>{const response=await h(post(data),env,ctx);return response.json();};
 const ask=async(id='111',prompt='hello')=>{const d=interaction();d.id=id;d.data.options=[{name:'prompt',value:prompt}];return call(d);};
 const deps={provider:{complete:vi.fn(async()=> 'Safe answer.')},guard:{allows:vi.fn(async()=>true)},fetch:vi.fn(async()=>new Response(null,{status:204}))};
 const consume=async index=>{const job=env.LLM_QUEUE.send.mock.calls[index][0];const msg={body:job,ack:vi.fn(),retry:vi.fn()};await handleLLMQueueMessage({messages:[msg]},env,ctx,deps);return msg;};
 return {db,env,h,store,budget,context,key,enable,call,ask,deps,consume};
}
const click=(base,id,type=3)=>({...base,type,data:{custom_id:id}});
const controls=body=>body.components.flatMap(x=>x.components);
describe('opt-in scoped conversation memory and continuation',()=>{
 it('defaults to stateless; server permission alone or personal consent alone do not store history',async()=>{
  const s=await setup();await s.ask();await s.consume(0);
  expect(s.deps.provider.complete.mock.calls[0][0]).toEqual({prompt:'hello'});
  expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_turns').all()).toHaveLength(0);
  await s.store.setEnabled(s.key,true);await s.ask('112');await s.consume(1);
  expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_turns').all()).toHaveLength(0);
  expect(JSON.parse(s.deps.fetch.mock.calls.at(-1)[1].body).components).toBeUndefined();
 });
 it('remembers safe delivered turns, guards full context and uses only own user/channel/guild',async()=>{
  const s=await setup();await s.enable();await s.ask();await s.consume(0);await s.ask('112','next');await s.consume(1);
  expect(s.deps.provider.complete.mock.calls[1][0]).toEqual({prompt:'next',history:[{role:'user',content:'hello'},{role:'assistant',content:'Safe answer.'}]});
  expect(s.deps.guard.allows.mock.calls[2][0]).toBe(JSON.stringify({history:[{role:'user',content:'hello'},{role:'assistant',content:'Safe answer.'}],prompt:'next'}));
  for(const change of [{userId:'556'},{channelId:'445'},{guildId:'334'},{isDM:true}]){
   const binding=await s.store.binding({...s.context,...change},true);expect(binding.sessionKey).not.toBe(s.key);expect(await s.store.history(binding)).toEqual([]);
  }
  expect(await s.budget.usage('333')).toBe(2);
 });
 it('continuation button opens actor-bound modal; submission is one new request with same scoped memory',async()=>{
  const s=await setup();await s.enable();await s.ask();await s.consume(0);
  const sent=JSON.parse(s.deps.fetch.mock.calls.at(-1)[1].body),button=controls(sent)[0].custom_id;
  const wrong=await s.call(click(interaction('ask','556'),button));expect(wrong.type).toBe(4);expect(wrong.data.content).toContain('không thuộc');
  const opened=await s.call(click(interaction(),button));expect(opened.type).toBe(9);
  expect(s.env.LLM_QUEUE.send).toHaveBeenCalledTimes(1);
  const d=click(interaction(),opened.data.custom_id,5);d.id='113';d.data.components=[{components:[{custom_id:'prompt',value:'followup'}]}];
  expect(await s.call(d)).toEqual({type:5});expect(await s.budget.usage('333')).toBe(2);
  const replay=await s.call(d);expect(replay.type).toBe(4);expect(s.env.LLM_QUEUE.send).toHaveBeenCalledTimes(2);
  await s.consume(1);expect(s.deps.provider.complete.mock.calls[1][0].history).toHaveLength(2);
 });
 it('user cannot DM memory/forget/continue; appointed manager can opt-in in DM',async()=>{
  const s=await setup();for(const name of ['memory','forget'])expect((await s.call(interaction(name,'555','444',null))).data.content).toContain('DM chỉ');
  s.db.sqlite.prepare("INSERT INTO bot_managers(user_id,granted_by,created_at) VALUES ('202','101',0)").run();
  const d=interaction('memory','202','444',null);d.data.options=[{name:'action',value:'on'}];
  expect((await s.call(d)).data.content).toContain('bật');expect(await s.budget.usage('333')).toBe(0);
 });
 it('memory off and forget erase turns, rotate epoch, invalidate buttons and prevent in-flight writes',async()=>{
  const s=await setup(),old=await s.enable();await s.ask();await s.consume(0);
  const oldButton=controls(JSON.parse(s.deps.fetch.mock.calls.at(-1)[1].body))[0].custom_id;
  const d=interaction('memory');d.data.options=[{name:'action',value:'off'}];expect((await s.call(d)).data.content).toContain('tắt');
  await s.store.remember(old,'late','old private','answer');expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_turns').all()).toHaveLength(0);
  expect((await s.budget.get(s.env.LLM_QUEUE.send.mock.calls[0][0].requestKey)).content).toBeNull();
  expect((await s.call(click(interaction(),oldButton))).type).toBe(4);
  expect((await s.store.state(s.key)).enabled).toBe(0);
 });
 it.each(['forget','off','expiry','server-off'])('does not release old cached context answer after %s',async action=>{
  const s=await setup();await s.enable();await s.ask();s.deps.fetch.mockResolvedValueOnce(new Response(null,{status:500}));
  await expect(s.consume(0)).rejects.toThrow('cached safe result');
  if(action==='forget')await s.store.forget(s.key);
  if(action==='off')await s.store.setEnabled(s.key,false);
  if(action==='expiry')s.db.sqlite.prepare('UPDATE ai_conversations SET expires_at = 0').run();
  if(action==='server-off')s.db.sqlite.prepare("UPDATE bot_ai_settings SET memory_enabled = 0 WHERE scope_id = '333'").run();
  await s.consume(0);expect(s.deps.provider.complete).toHaveBeenCalledTimes(1);
  expect(JSON.parse(s.deps.fetch.mock.calls.at(-1)[1].body).content).toBe(MEMORY_CHANGED);
  expect(await s.budget.usage('333')).toBe(1);
 });
 it('never records blocked input/output, guard error or upstream error',async()=>{
  const s=await setup();await s.enable();
  for(const [i,stage] of ['input','output','guard','provider'].entries()){
   s.deps.guard.allows.mockImplementation(async(_text,_mode,where)=>stage==='guard'?Promise.reject(Error('secret')):where!==stage);
   s.deps.provider.complete.mockImplementation(async()=>stage==='provider'?Promise.reject(Error('secret')):'answer');
   await s.ask(String(120+i));await s.consume(i);
  }
  expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_turns').all()).toHaveLength(0);
 });
 it('TTL expires without renewal; opt-in again cannot revive old turns',async()=>{
  const s=await setup(),binding=await s.enable();await s.store.remember(binding,'x','old','answer');
  const expires=(await s.store.state(s.key)).expires_at;
  expect(await s.store.history(binding,expires+1)).toEqual([]);
  await s.store.setEnabled(s.key,true,expires+1);expect(await s.store.history(await s.store.binding(s.context,true),expires+2)).toEqual([]);
  expect(MEMORY_TTL_MS).toBe(86400000);
 });
 it('does not silently compact or truncate when technical history ceiling is exceeded',async()=>{
  const s=await setup(),binding=await s.enable();await s.store.remember(binding,'large','a'.repeat(MAX_HISTORY_BYTES),'answer');
  await expect(s.store.history(binding)).rejects.toThrow('capacity');
 });
 it('redacts configured secrets in stored prompts as well as answers',async()=>{
  const s=await setup();await s.enable();s.deps.provider.complete.mockResolvedValue('answer '+s.env.LLM_API_KEY);
  await s.ask('111','prompt '+s.env.LLM_API_KEY);await s.consume(0);
  const text=JSON.stringify(s.db.sqlite.prepare('SELECT * FROM ai_conversation_turns').all());
  expect(text).not.toContain(s.env.LLM_API_KEY);expect(text).toContain('[REDACTED]');
 });
 it('memory persistence failure after successful delivery does not re-send or re-call AI',async()=>{
  const s=await setup();await s.enable();await s.ask();const spy=vi.spyOn(Conversations.prototype,'remember').mockRejectedValue(Error('DB unavailable'));
  await s.consume(0);await s.consume(0);expect(s.deps.fetch).toHaveBeenCalledTimes(1);expect(s.deps.provider.complete).toHaveBeenCalledTimes(1);spy.mockRestore();
 });
});
describe('session backpressure, ordering and AI pause integration',()=>{
 it('accepts only 3 pending jobs/session atomically and does not charge a refused fourth',async()=>{
  const s=await setup();await Promise.all([s.ask('111'),s.ask('112'),s.ask('113')]);
  const fourth=await s.ask('114');expect(fourth.data.content).toContain('chưa nhận');expect(await s.budget.usage('333')).toBe(3);expect(s.env.LLM_QUEUE.send).toHaveBeenCalledTimes(3);
  await s.consume(0);expect(await s.ask('114')).toEqual({type:5});expect(await s.budget.usage('333')).toBe(4);
 });
 it('serializes in admission order; duplicate deliveries cannot steal live locks',async()=>{
  const s=await setup();await s.enable();await s.ask('111','first');await s.ask('112','second');
  const later=await s.consume(1);expect(later.retry).toHaveBeenCalledWith({delaySeconds:120});expect(s.deps.provider.complete).not.toHaveBeenCalled();
  const first=s.env.LLM_QUEUE.send.mock.calls[0][0];expect(await s.store.lock(s.key,first.requestKey)).toBe(true);expect(await s.store.lock(s.key,first.requestKey)).toBe(false);await s.store.unlock(s.key,first.requestKey);
  await s.consume(0);await s.consume(1);expect(s.deps.provider.complete.mock.calls[1][0].history[0].content).toBe('first');
 });
 it('policy pause/allowlist rejects before quota; panel/status remain accessible',async()=>{
  const s=await setup();s.db.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id,ai_enabled) VALUES ('global',0)").run();
  expect((await s.ask()).data.content).toContain('tạm dừng');expect(await s.budget.usage('333')).toBe(0);
  expect((await s.call(interaction('ping'))).data.content).toBe('Pong!');
  expect((await s.call(interaction('ai-control','101','444',null))).data.content).toContain('TẠM DỪNG');
 });
 it('pause between admission and generation makes no model/guard calls; queued request charged only once',async()=>{
  const s=await setup();await s.ask();s.db.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id,ai_enabled) VALUES ('global',0)").run();
  await s.consume(0);expect(s.deps.provider.complete).not.toHaveBeenCalled();expect(s.deps.guard.allows).not.toHaveBeenCalled();
  expect(JSON.parse(s.deps.fetch.mock.calls[0][1].body).content).toBe(AI_PAUSED);expect(await s.budget.usage('333')).toBe(1);
 });
 it('pause while provider is in flight suppresses the generated answer',async()=>{
  const s=await setup();await s.ask();s.deps.provider.complete.mockImplementation(async()=>{s.db.sqlite.prepare("INSERT INTO bot_ai_settings(scope_id,ai_enabled) VALUES ('global',0)").run();return 'must not release';});
  await s.consume(0);expect(JSON.parse(s.deps.fetch.mock.calls[0][1].body).content).toBe(AI_PAUSED);
 });
 it('missing policy schema fails closed before admission/provider',async()=>{
  const s=await setup();s.db.sqlite.exec('DROP TABLE bot_ai_settings');expect((await s.ask()).data.content).toContain('Chưa thể');expect(s.env.LLM_QUEUE.send).not.toHaveBeenCalled();
 });
 it('cron physically deletes expired turns/buttons/drafts/locks without resetting epochs',async()=>{
  const s=await setup(),binding=await s.enable();await s.store.remember(binding,'x','private','answer',Date.now()-2*MEMORY_TTL_MS);
  s.db.sqlite.prepare("INSERT INTO ai_conversation_buttons VALUES ('old','button',?,1,0,NULL)").run(s.key);
  s.db.sqlite.prepare("INSERT INTO ai_conversation_locks VALUES (?, 'x',0)").run(s.key);
  let task;worker.scheduled({},s.env,{waitUntil(p){task=p;}});await task;
  expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_turns').all()).toHaveLength(0);expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_buttons').all()).toHaveLength(0);expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_locks').all()).toHaveLength(0);
  expect(await s.store.state(s.key)).not.toBeNull();
 });
 it('registers local schemas with correct guild/DM contexts only; no remote calls',()=>{
  const global=commandDefinitions('global'),by=name=>global.find(x=>x.name===name);
  expect(by('settings').contexts).toEqual([0]);expect(by('ai-control').contexts).toEqual([1]);expect(by('memory').contexts).toEqual([0,1]);
  expect(commandDefinitions('guild').some(x=>x.name==='ai-control')).toBe(false);
 });
});

describe('consent and chunk-delivery race regressions',()=>{
 it('forget never revives consent after expiry or extends its original deadline',async()=>{
  const s=await setup();await s.enable();const expiry=(await s.store.state(s.key)).expires_at;
  await s.store.forget(s.key);expect((await s.store.state(s.key)).expires_at).toBe(expiry);
  s.db.sqlite.prepare('UPDATE ai_conversations SET expires_at = 0').run();await s.store.forget(s.key);
  expect((await s.store.binding(s.context,true)).epoch).toBeNull();
 });
 it('forget during provider execution suppresses context-bearing output and persistence',async()=>{
  const s=await setup();await s.enable();await s.ask();s.deps.provider.complete.mockImplementation(async()=>{await s.store.forget(s.key);return 'old context';});
  await s.consume(0);expect(JSON.parse(s.deps.fetch.mock.calls[0][1].body).content).toBe(MEMORY_CHANGED);
  expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_turns').all()).toHaveLength(0);
 });
 it('pause between chunks stops further chunks; retry sends only deterministic pause notice without model call',async()=>{
  const s=await setup();await s.ask();s.deps.provider.complete.mockResolvedValue('x'.repeat(4001));
  s.deps.fetch.mockImplementation(async()=>{s.db.sqlite.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id,ai_enabled) VALUES ('global',0)").run();return new Response(null,{status:204});});
  await expect(s.consume(0)).rejects.toThrow('cached safe result');expect(s.deps.fetch).toHaveBeenCalledTimes(1);
  await s.consume(0);expect(s.deps.provider.complete).toHaveBeenCalledTimes(1);expect(JSON.parse(s.deps.fetch.mock.calls.at(-1)[1].body).content).toBe(AI_PAUSED);
 });
 it('pause prevents dispatch of subsequent provider retry attempts, not only job admission',async()=>{
  const s=await setup();await s.ask();let upstreamCalls=0;
  const fetcher=vi.fn(async(url)=>{
   if(String(url).startsWith('https://discord.com/'))return new Response(null,{status:204});
   upstreamCalls++;s.db.sqlite.prepare("INSERT OR IGNORE INTO bot_ai_settings(scope_id,ai_enabled) VALUES ('global',0)").run();return new Response(null,{status:503});
  });
  const job=s.env.LLM_QUEUE.send.mock.calls[0][0];await handleLLMQueueMessage({messages:[{body:job,ack:vi.fn(),retry:vi.fn()}]},s.env,ctx,{fetch:fetcher});
  expect(upstreamCalls).toBe(1);expect(JSON.parse(fetcher.mock.calls.at(-1)[1].body).content).toBe(AI_PAUSED);
 });
});

describe('final policy persistence and exhausted delivery',()=>{
 it('does not store a turn when server memory is disabled while delivery is in flight',async()=>{
  const s=await setup();await s.enable();await s.ask();
  s.deps.fetch.mockImplementation(async()=>{s.db.sqlite.prepare("UPDATE bot_ai_settings SET memory_enabled = 0 WHERE scope_id = '333'").run();return new Response(null,{status:204});});
  await s.consume(0);expect(s.db.sqlite.prepare('SELECT * FROM ai_conversation_turns').all()).toHaveLength(0);
  expect((await s.budget.get(s.env.LLM_QUEUE.send.mock.calls[0][0].requestKey)).status).toBe('completed');
 });
 it('terminal delivery failure is visible metadata and no longer poisons FIFO for accepted jobs',async()=>{
  const s=await setup();await s.enable();await s.ask('111');await s.ask('112');
  const job=s.env.LLM_QUEUE.send.mock.calls[0][0],message={body:job,attempts:13,ack:vi.fn(),retry:vi.fn()};
  s.deps.fetch.mockResolvedValueOnce(new Response(null,{status:500}));
  await handleLLMQueueMessage({messages:[message]},s.env,ctx,s.deps);
  expect(message.ack).toHaveBeenCalled();expect(await s.budget.get(job.requestKey)).toMatchObject({status:'completed',content:null,outcome:'delivery_exhausted'});
  await s.consume(1);expect(s.deps.provider.complete).toHaveBeenCalledTimes(2);expect(await s.budget.usage('333')).toBe(2);
 });
});
