import { afterEach, describe, expect, it, vi } from 'vitest';
import { userTier } from '../src/permissions';
import { RequestBudget } from '../src/request-budget';
import { createHandler } from '../src/index';
import { handlePanelInteraction, panelView } from '../src/control-panel';
import { safetyMode } from '../src/safety';
import { handleLLMQueueMessage } from '../src/llm-queue';
import { createChannelMessage, editWebhookResponse, sendChannelPayload } from '../src/discord-rest';
import { signGatewayRequest } from '../src/gateway-auth';
import { SQLiteD1 } from './sqlite-d1.mjs';
import { DiscordMessageGateway } from '../gateway/gateway-core.mjs';
const dbs=[];
const env=()=>{const db=new SQLiteD1();dbs.push(db);return {BOT_OWNER_IDS:'101',LLM_USAGE_DB:db,LLM_QUEUE:{send:vi.fn().mockResolvedValue(undefined)},LLM_API_KEY:'fixture-key',LLM_MODEL:'model',SAFETY_MODEL:'guard',DISCORD_BOT_TOKEN:'fixture-bot-token'};};
afterEach(()=>{for(const d of dbs.splice(0))d.close();});
const payload=(who='202',guild='333',command='ask',permissions='0')=>({id:'111',type:2,application_id:'444',token:'fixture',...(guild?{guild_id:guild,member:{user:{id:who},permissions}}:{user:{id:who}}),channel_id:'555',data:{name:command,options:[{name:'prompt',value:'hello'}]}});
const req=data=>new Request('https://worker.test/',{method:'POST',body:JSON.stringify(data)});
const ctx={waitUntil(){}};
async function click(e,actor,id,type=3,extra={}){return handlePanelInteraction({type,user:{id:actor},data:{custom_id:id,...extra}},e);}
async function confirmation(e,action='grant',target='202',actor='101') {
 const response=await click(e,actor,`panel:${action}-modal`,5,{components:[{components:[{custom_id:'target',value:target}]}]});
 return (await response.json()).data.components?.[0].components?.[0].custom_id;
}
async function grant(e,id='202'){return click(e,'101',await confirmation(e,'grant',id));}
async function revoke(e,id='202'){return click(e,'101',await confirmation(e,'revoke',id));}
describe('owner-appointed bot roles',()=>{
 it('has exactly three tiers and never promotes Discord Administrator automatically',async()=>{
  const e=env();expect(await userTier(e,e.LLM_USAGE_DB,'101')).toBe('owner');expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
  await grant(e);expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('manager');
  const h=createHandler({verify:async()=>true});await h(req(payload('303','333','ask','8')),e,ctx);
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT exempt FROM ai_jobs').get().exempt).toBe(0);
 });
 it('allows owner and appointed managers to DM, rejects ordinary users even with spoofed permissions',async()=>{
  const e=env(),h=createHandler({verify:async()=>true});await grant(e);
  for(const who of ['101','202']){const p=payload(who,null);p.id=who;expect(await(await h(req(p),e,ctx)).json()).toEqual({type:5});}
  const p=payload('303',null);p.permissions='8';
  expect((await(await h(req(p),e,ctx)).json()).data.content).toContain('DM chỉ dành');
  expect(e.LLM_QUEUE.send).toHaveBeenCalledTimes(2);
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT SUM(request_count) AS n FROM daily_ai_requests').get().n).toBe(0);
 });
 it('isolates 1000 request limits by server and exempts managers without incrementing counters',async()=>{
  const e=env(),b=new RequestBudget(e.LLM_USAGE_DB);
  for(let i=0;i<1000;i++)expect(await b.admit(`a-${i}`,'333')).toBe('accepted');
  expect(await b.admit('a-over','333')).toBe('limited');expect(await b.admit('b-first','666')).toBe('accepted');
  expect(await b.admit('manager','333',true)).toBe('accepted');expect(await b.admit('owner','333',true)).toBe('accepted');
  expect(await b.usage('333')).toBe(1000);expect(await b.usage('666')).toBe(1);
  expect(await b.admit('manager','333',true)).toBe('duplicate');expect(await b.usage('333')).toBe(1000);
 });
 it('enforces quota bypass at actual signed-command ingress',async()=>{
  const e=env(),b=new RequestBudget(e.LLM_USAGE_DB),h=createHandler({verify:async()=>true});await grant(e);
  for(let i=0;i<1000;i++)await b.admit(`fill-${i}`,'333');
  for(const who of ['101','202']){const p=payload(who);p.id=who;expect(await(await h(req(p),e,ctx)).json()).toEqual({type:5});}
  const p=payload('303');p.id='303';expect((await(await h(req(p),e,ctx)).json()).data.content).toContain('1.000');
  expect(await b.usage('333')).toBe(1000);
 });
 it('processes DM events without mentions but still requires mentions inside servers',async()=>{
  const dispatch=vi.fn().mockResolvedValue(undefined),g=new DiscordMessageGateway('42',dispatch);
  await g.receive({op:0,t:'MESSAGE_CREATE',s:1,d:{id:'1',content:'panel',author:{id:'101'},channel_id:'555'}});
  await g.receive({op:0,t:'MESSAGE_CREATE',s:2,d:{id:'2',content:'hello',author:{id:'101'},channel_id:'555',guild_id:'333'}});
  expect(dispatch).toHaveBeenCalledTimes(1);expect(dispatch.mock.calls[0][0]).toBe('panel');
 });
 it('keeps DM safety strict even for privileged users and relaxed guilds',()=>{
  expect(safetyMode({RELAXED_GUILD_IDS:'333'},{guildId:'333',isDM:true})).toBe('strict');
 });
});
describe('native Discord owner DM panel',()=>{
 it('renders working buttons without credential values',async()=>{
  const e=env(),view=await panelView(e);expect(view.components[0].components.map(x=>x.custom_id)).toEqual(['panel:refresh','panel:grant','panel:revoke']);
  expect(JSON.stringify(view)).not.toContain(e.LLM_API_KEY);expect(view.allowed_mentions).toEqual({parse:[]});
 });
 it('only owner can open or mutate; server use and manager self-escalation are denied',async()=>{
  const e=env();await grant(e);
  for(const actor of ['202','303'])expect((await(await click(e,actor,'panel:confirm:grant:404')).json()).data.content).toContain('chỉ dành cho chủ bot');
  const denied=await handlePanelInteraction({type:3,guild_id:'333',member:{user:{id:'101'}},data:{custom_id:'panel:confirm:grant:404'}},e);
  expect((await denied.json()).data.content).toContain('chỉ dành cho chủ bot');expect(await userTier(e,e.LLM_USAGE_DB,'404')).toBe('user');
 });
 it('uses a modal then confirmation; only confirmation writes roles and audit',async()=>{
  const e=env();expect((await(await click(e,'101','panel:grant')).json()).type).toBe(9);
  const modal=await click(e,'101','panel:grant-modal',5,{components:[{components:[{custom_id:'target',value:'202'}]}]});
  const confirmation=await modal.json();expect(confirmation.data.components[0].components[0].custom_id).toMatch(/^panel:confirm:[0-9a-f]{32}$/);
  expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');await grant(e);expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('manager');
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_admin_audit').all()).toHaveLength(1);
 });
 it('revokes immediately and records the actor without changing owner rights',async()=>{
  const e=env();await grant(e);await revoke(e);
  expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
  await click(e,'101','panel:confirm:revoke:101');expect(await userTier(e,e.LLM_USAGE_DB,'101')).toBe('owner');
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT action FROM bot_admin_audit ORDER BY id').all().map(x=>x.action)).toEqual(['grant_manager','revoke_manager']);
 });
 it.each(['not-an-id','101','202;DROP TABLE bot_managers','<@202>'])('rejects invalid/protected modal target %s',async target=>{
  const e=env();const r=await click(e,'101','panel:grant-modal',5,{components:[{components:[{custom_id:'target',value:target}]}]});
  expect((await r.json()).data.content).toContain('không hợp lệ');expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT COUNT(*) AS n FROM bot_managers').get().n).toBe(0);
 });
 it('rejects legacy action/target IDs and fabricated confirmation nonces',async()=>{
  const e=env();
  for(const id of ['panel:confirm:grant:202',`panel:confirm:${'a'.repeat(32)}`]) {
   await click(e,'101',id);expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
  }
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_admin_audit').all()).toHaveLength(0);
 });
 it('binds confirmation to its owner and expires after 120 seconds',async()=>{
  const e=env();e.BOT_OWNER_IDS='101,102';const id=await confirmation(e);
  const pending=e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_panel_confirmations').get();
  expect(pending.expires_at-Date.now()).toBeGreaterThan(119000);expect(pending.expires_at-Date.now()).toBeLessThanOrEqual(120000);
  await click(e,'102',id);expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
  e.LLM_USAGE_DB.sqlite.prepare('UPDATE bot_panel_confirmations SET expires_at = 0').run();
  await click(e,'101',id);expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_admin_audit').all()).toHaveLength(0);
 });
 it('consumes once so replay cannot resurrect a revoked manager or duplicate audit',async()=>{
  const e=env(),id=await confirmation(e);await click(e,'101',id);await click(e,'101',id);
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_admin_audit').all()).toHaveLength(1);
  await revoke(e);await click(e,'101',id);expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_admin_audit').all()).toHaveLength(2);
 });
 it('invalidates a cancelled confirmation rather than only hiding the panel',async()=>{
  const e=env(),id=await confirmation(e);await click(e,'101',id.replace('panel:confirm:','panel:cancel:'));
  await click(e,'101',id);expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_admin_audit').all()).toHaveLength(0);
 });
 it('protects a pending target that becomes an owner before confirmation',async()=>{
  const e=env(),id=await confirmation(e);e.BOT_OWNER_IDS='101,202';await click(e,'101',id);
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_managers').all()).toHaveLength(0);
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_admin_audit').all()).toHaveLength(0);
 });
 it('revocation also cancels queued DM replies before any model call',async()=>{
  const e=env(),b=new RequestBudget(e.LLM_USAGE_DB);await b.admit('dm-job','dm:202',true);
  const provider={complete:vi.fn()},guard={allows:vi.fn()},fetcher=vi.fn();
  await handleLLMQueueMessage({messages:[{body:{requestKey:'dm-job',prompt:'hello',isDM:true,userId:'202',channelId:'555'}}]},e,ctx,{provider,guard,fetch:fetcher});
  expect(provider.complete).not.toHaveBeenCalled();expect(fetcher).not.toHaveBeenCalled();expect((await b.get('dm-job')).status).toBe('completed');
 });
});


describe('panel and transport bounds',()=>{
 it('keeps 25 maximal-length manager IDs within the Discord field limit',async()=>{
  const e=env();
  for(let i=0;i<25;i++)e.LLM_USAGE_DB.sqlite.prepare('INSERT INTO bot_managers VALUES (?, ?, ?)').run(String(10000000000000000000n+BigInt(i)),'101',i);
  const view=await panelView(e),field=view.embeds[0].fields[0];
  expect(field.value.split('\n')).toHaveLength(25);expect(field.value.length).toBeLessThanOrEqual(1024);
  expect(view.embeds[0].fields.every(x=>x.value.length<=1024)).toBe(true);
 });
 it('denies empty-guild and member-shaped panel requests rather than treating them as owner DM',async()=>{
  const e=env();
  for(const extra of [{guild_id:''},{member:{user:{id:'101'}}}]){
   const r=await handlePanelInteraction({type:3,user:{id:'101'},...extra,data:{custom_id:'panel:confirm:grant:202'}},e);
   expect((await r.json()).data.content).toContain('chỉ dành cho chủ bot');
  }
  expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
 });
 it('rejects contradictory Discord DM/guild identities before using role privileges',async()=>{
  const e=env(),h=createHandler({verify:async()=>true});
  const dm=payload('303',null);dm.member={user:{id:'101'}};
  const guild=payload('303');guild.user={id:'101'};
  for(const p of [dm,guild])expect((await h(req(p),e,ctx)).status).toBe(400);
  expect(e.LLM_QUEUE.send).not.toHaveBeenCalled();
 });
 it('readiness requires the manager, audit and quota schemas, not only AI jobs',async()=>{
  const e=env(),h=createHandler();
  expect((await h(new Request('https://worker.test/ready'),e,ctx)).status).toBe(200);
  e.LLM_USAGE_DB.sqlite.exec('DROP TABLE bot_managers');
  expect((await h(new Request('https://worker.test/ready'),e,ctx)).status).toBe(503);
 });
 it('opens owner panel from authenticated Gateway DM but denies guild/manager/unsigned requests',async()=>{
  const e={...env(),GATEWAY_SHARED_SECRET:'TEST-gateway-hmac-7ea64b9ff08b42d6a3d952'},fetcher=vi.fn().mockResolvedValue(new Response(null,{status:200})),h=createHandler({fetch:fetcher});
  await grant(e);
  async function send(who,guild,authenticated=true){
   const timestamp=String(Math.floor(Date.now()/1000)),body=JSON.stringify({messageId:'111',userId:who,channelId:'555',...(guild?{guildId:guild}:{}),prompt:'panel'});
   return h(new Request('https://worker.test/gateway/messages',{method:'POST',body,headers:{'x-gateway-timestamp':timestamp,'x-gateway-signature':authenticated?await signGatewayRequest(e.GATEWAY_SHARED_SECRET,timestamp,body):'invalid'}}),e,ctx);
  }
  expect((await send('101',undefined,false)).status).toBe(401);
  expect((await send('202')).status).toBe(403);
  expect((await send('303')).status).toBe(403);
  expect((await send('101')).status).toBe(202);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetcher.mock.calls[0][1].body).embeds[0].title).toContain('Control Panel');
  // "panel" inside a guild is ordinary chat, never an administrative panel.
  expect((await send('101','333')).status).toBe(202);expect(fetcher).toHaveBeenCalledTimes(1);expect(e.LLM_QUEUE.send).toHaveBeenCalledTimes(1);
 });
 it('applies finite timeouts, refuses redirects, encodes webhook tokens and suppresses mentions',async()=>{
  const f=vi.fn().mockImplementation(async()=>new Response(null,{status:200}));
  await createChannelMessage('555','hello','fixture',f,'stable');
  await editWebhookResponse('444','a/b?secret','hello',f);
  await sendChannelPayload('555',{content:'hello',allowed_mentions:{parse:['everyone']}},'fixture',f);
  for(const [,options] of f.mock.calls){expect(options.redirect).toBe('error');expect(options.signal).toBeInstanceOf(AbortSignal);expect(JSON.parse(options.body).allowed_mentions).toEqual({parse:[]});}
  expect(f.mock.calls[1][0]).toContain('/a%2Fb%3Fsecret/');
  expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject({nonce:'stable:0',enforce_nonce:true});
  await expect(createChannelMessage('../escape','x','fixture',f)).rejects.toThrow();
  await expect(editWebhookResponse('../escape','token','x',f)).rejects.toThrow();
  expect(f).toHaveBeenCalledTimes(3);
 });
 it('records no grant if the audit write fails, with a generic non-secret failure',async()=>{
  const e=env();e.LLM_USAGE_DB.sqlite.exec('DROP TABLE bot_admin_audit');
  const r=await grant(e);expect((await r.json()).data.content).toContain('Panel');
  expect(await userTier(e,e.LLM_USAGE_DB,'202')).toBe('user');
 });
});

describe('command registration schema (offline only)',()=>{
 it('makes the panel a global bot-DM-only command, never a guild command',async()=>{
  const {commandDefinitions}=await import('../scripts/register-commands.mjs');
  expect(commandDefinitions('guild').some(x=>x.name==='panel')).toBe(false);
  const commands=commandDefinitions('global');
  expect(commands.find(x=>x.name==='panel')).toMatchObject({contexts:[1],integration_types:[0]});
  expect(commands.find(x=>x.name==='ask')).toMatchObject({contexts:[0,1],integration_types:[0]});
  expect(commands.some(x=>['weather','wiki','loadout'].includes(x.name))).toBe(false);
 });
 it('rejects invalid IDs before registration and uses safe REST options with a mock fetch',async()=>{
  const {registerCommands}=await import('../scripts/register-commands.mjs');
  const f=vi.fn().mockResolvedValue(new Response(JSON.stringify([{},{}]),{status:200}));
  await expect(registerCommands({DISCORD_APPLICATION_ID:'../bad',DISCORD_BOT_TOKEN:'fixture',REGISTER_SCOPE:'global'},f)).rejects.toThrow('numeric');
  expect(f).not.toHaveBeenCalled();
  await expect(registerCommands({DISCORD_APPLICATION_ID:'444',DISCORD_BOT_TOKEN:'fixture',REGISTER_SCOPE:'global'},f)).resolves.toBe('Registered 2 global commands.');
  expect(f.mock.calls[0][0]).toBe('https://discord.com/api/v10/applications/444/commands');
  expect(f.mock.calls[0][1]).toMatchObject({method:'PUT',redirect:'error'});expect(f.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
 });
});
