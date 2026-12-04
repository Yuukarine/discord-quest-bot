import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscordAdminREST, handleModerationInteraction, authorizeGuildAdministration, DiscordPermission, createPendingAction, claimPendingAction } from '../src/discord-admin';
import { SQLiteD1 } from './sqlite-d1.mjs';
const dbs=[];
afterEach(()=>{for(const db of dbs.splice(0))db.close();});
function fixture(){
 const db=new SQLiteD1();dbs.push(db);
 const env={BOT_OWNER_IDS:'101',LLM_USAGE_DB:db,DISCORD_BOT_TOKEN:'private-token'};
 const roles=[{id:'333',position:0,permissions:'0'},{id:'11',position:10,permissions:String(8n)},{id:'22',position:20,permissions:String(8n)},{id:'33',position:1,permissions:'0'}];
 const guild={id:'333',owner_id:'999'};
 const members={'101':{user:{id:'101'},roles:['11']},'202':{user:{id:'202'},roles:['11']},'303':{user:{id:'303'},roles:['33']},'404':{user:{id:'404'},roles:['33']},'42':{user:{id:'42',bot:true},roles:['22']},'999':{user:{id:'999'},roles:[]}};
 const state={mutationStatus:204,networkError:false}; const calls=[];
 const fetcher=vi.fn(async(url,options)=>{
  const path=new URL(url).pathname.replace('/api/v10','');calls.push({path,...options});
  if(options.method!=='GET') {if(state.networkError)throw new Error('private-token provider body');return new Response(state.mutationStatus===204?null:'private-token discord body',{status:state.mutationStatus});}
  let value=path==='/users/@me'?{id:'42'}:path==='/guilds/333'?guild:path==='/guilds/333/roles'?roles:path==='/channels/555'?{id:'555',guild_id:'333',permission_overwrites:[]}:path==='/channels/555/messages/666'?{id:'666',channel_id:'555',content:'MUST_NOT_STORE'}:path.startsWith('/guilds/333/members/')?members[path.split('/').at(-1)]:null;
  return new Response(JSON.stringify(value),{status:value?200:404});
 });
 return {db,env,roles,guild,members,state,calls,fetcher};
}
const command=(action='timeout',values={user:'303',minutes:10},actor='101',guild='333')=>({type:2,guild_id:guild,member:{user:{id:actor},permissions:'8'},data:{name:'moderate',options:[{name:action,options:Object.entries(values).map(([name,value])=>({name,value}))}]}});
const click=(id,actor='101',guild='333')=>({type:3,guild_id:guild,member:{user:{id:actor}},data:{custom_id:id}});
async function preview(f,c=command()){return(await(await handleModerationInteraction(c,f.env,f.fetcher)).json()).data;}
const mutations=f=>f.calls.filter(x=>x.method!=='GET');
const idFrom=data=>data.components[0].components[0].custom_id;

describe('native deterministic moderation',()=>{
 it('previews only; confirmation performs once, records audit, and never stores message bodies',async()=>{
  const f=fixture(),p=await preview(f);expect(p.content).toContain('Xem trước');expect(p.allowed_mentions).toEqual({parse:[]});expect(mutations(f)).toHaveLength(0);
  const response=await preview(f,click(idFrom(p)));expect(response.content).toContain('Discord đã xác nhận');
  expect(mutations(f)).toHaveLength(1);expect(mutations(f)[0].method).toBe('PATCH');
  const value=JSON.parse(mutations(f)[0].body).communication_disabled_until;expect(Date.parse(value)).toBeGreaterThan(Date.now());
  expect(f.db.sqlite.prepare('SELECT status FROM bot_admin_actions').get().status).toBe('completed');expect(f.db.sqlite.prepare('SELECT status,target_id FROM bot_guild_audit').get()).toMatchObject({status:'completed',target_id:'303'});
  expect((await preview(f,click(idFrom(p)))).content).toContain('đã dùng');expect(mutations(f)).toHaveLength(1);
  expect(f.db.sqlite.prepare('SELECT COUNT(*) n FROM ai_jobs').get().n).toBe(0);
 });
 it.each(['kick','ban','untimeout'])('implements %s only after explicit confirmation',async(action)=>{
  const f=fixture(),p=await preview(f,command(action,{user:'303'}));await preview(f,click(idFrom(p)));
  expect(mutations(f)).toHaveLength(1);const m=mutations(f)[0];
  if(action==='kick')expect(m.method).toBe('DELETE');
  if(action==='ban'){expect(m.method).toBe('PUT');expect(JSON.parse(m.body)).toEqual({delete_message_seconds:0});}
  if(action==='untimeout')expect(JSON.parse(m.body)).toEqual({communication_disabled_until:null});
 });
 it('requires guild context even for owner',async()=>{const f=fixture(),c=command();delete c.guild_id;expect((await preview(f,c)).content).toContain('chỉ dùng trong server');expect(f.calls).toHaveLength(0);});
 it('does not elevate ordinary Discord Administrator into bot manager',async()=>{const f=fixture();f.members['303'].roles=['11'];expect((await preview(f,command('kick',{user:'404'},'303'))).content).toContain('do chủ bot cấp');expect(f.calls).toHaveLength(0);});
 it('permits explicitly appointed manager with actual Discord permission',async()=>{const f=fixture();f.db.sqlite.prepare('INSERT INTO bot_managers(user_id,granted_by,created_at) VALUES (?,?,?)').run('202','101',1);expect((await preview(f,command('kick',{user:'303'},'202'))).content).toContain('Xem trước');});
 it.each(['actor','bot'])('denies when %s lacks Discord permission despite owner bot rank',async(who)=>{const f=fixture();f.members[who==='actor'?'101':'42'].roles=['33'];expect((await preview(f,command('kick',{user:'303'}))).content).toContain('thiếu quyền Discord');expect(mutations(f)).toHaveLength(0);});
 it.each(['actor','bot'])('rechecks %s permission at confirmation time',async(who)=>{const f=fixture(),p=await preview(f);f.members[who==='actor'?'101':'42'].roles=['33'];expect((await preview(f,click(idFrom(p)))).content).toContain('thiếu quyền Discord');expect(mutations(f)).toHaveLength(0);});
 it('revoked manager cannot confirm old preview',async()=>{const f=fixture();f.db.sqlite.prepare('INSERT INTO bot_managers(user_id,granted_by,created_at) VALUES (?,?,?)').run('202','101',1);const p=await preview(f,command('kick',{user:'303'},'202'));f.db.sqlite.prepare('DELETE FROM bot_managers').run();expect((await preview(f,click(idFrom(p),'202'))).content).toContain('Không được xác nhận');expect(mutations(f)).toHaveLength(0);});
 it.each(['101','42','999'])('denies self/bot/guild-owner target %s',async(target)=>{const f=fixture();expect((await preview(f,command('kick',{user:target}))).content).toContain('chính bạn');expect(mutations(f)).toHaveLength(0);});
 it('denies bot accounts and equal/higher role targets',async()=>{const f=fixture();f.members['303'].user.bot=true;expect((await preview(f)).content).toContain('target là bot');f.members['303'].user.bot=false;f.members['303'].roles=['11'];expect((await preview(f)).content).toContain('phải cao hơn');});
 it('does not timeout Administrator even below actor hierarchy',async()=>{const f=fixture();f.roles.find(r=>r.id==='33').permissions='8';expect((await preview(f)).content).toContain('Administrator');});
 it('rejects wrong actor, wrong guild and expired confirmations',async()=>{const f=fixture(),p=await preview(f),id=idFrom(p);expect((await preview(f,click(id,'202'))).content).toContain('Không được xác nhận');expect((await preview(f,click(id,'101','444'))).content).toContain('không thuộc');f.db.sqlite.prepare('UPDATE bot_admin_actions SET expires_at=0').run();expect((await preview(f,click(id))).content).toContain('hết hạn');expect(mutations(f)).toHaveLength(0);});
 it('claims atomically under concurrent confirmation attempts',async()=>{const f=fixture(),p=await preview(f),id=idFrom(p);const responses=await Promise.all([preview(f,click(id)),preview(f,click(id))]);expect(mutations(f)).toHaveLength(1);expect(responses.filter(x=>x.content.includes('Discord đã xác nhận'))).toHaveLength(1);});
 it.each([429,403,500])('records HTTP %s failure and never retries mutation or leaks upstream body',async(status)=>{const f=fixture(),p=await preview(f);f.state.mutationStatus=status;const r=await preview(f,click(idFrom(p)));expect(r.content).toContain(`HTTP ${status}`);expect(r.content).not.toContain('private-token');expect(mutations(f)).toHaveLength(1);expect(f.db.sqlite.prepare('SELECT status FROM bot_admin_actions').get().status).toBe('failed');await preview(f,click(idFrom(p)));expect(mutations(f)).toHaveLength(1);});
 it('seals confirmation after ambiguous network failure',async()=>{const f=fixture(),p=await preview(f);f.state.networkError=true;const r=await preview(f,click(idFrom(p)));expect(r.content).toContain('chưa xác định');expect(r.content).not.toContain('private-token');await preview(f,click(idFrom(p)));expect(mutations(f)).toHaveLength(1);});
 it('deletes only verified same-guild message and does not store content',async()=>{const f=fixture(),p=await preview(f,command('delete',{channel:'555',message:'666'}));expect(p.content).toContain('Xem trước');await preview(f,click(idFrom(p)));expect(mutations(f)[0]).toMatchObject({method:'DELETE',path:'/channels/555/messages/666'});expect(JSON.stringify(f.db.sqlite.prepare('SELECT * FROM bot_admin_actions').get())).not.toContain('MUST_NOT_STORE');});
 it('rejects other-guild channel and channel overwrites',async()=>{const f=fixture();const original=f.fetcher;f.fetcher=vi.fn(async(url,opt)=>url.endsWith('/channels/555')?new Response(JSON.stringify({id:'555',guild_id:'444',permission_overwrites:[]})):original(url,opt));expect((await preview(f,command('delete',{channel:'555',message:'666'}))).content).toContain('không thuộc server');expect(mutations(f)).toHaveLength(0);});
 it('honors member-specific channel deny, not just guild permission',async()=>{const f=fixture();f.roles.find(x=>x.id==='11').permissions=String(8192n|1024n);f.roles.find(x=>x.id==='22').permissions=String(8192n|1024n);const original=f.fetcher;f.fetcher=vi.fn(async(url,opt)=>url.endsWith('/channels/555')?new Response(JSON.stringify({id:'555',guild_id:'333',permission_overwrites:[{id:'101',type:1,allow:'0',deny:'8192'}]})):original(url,opt));expect((await preview(f,command('delete',{channel:'555',message:'666'}))).content).toContain('thiếu quyền hiệu lực');});
 it.each([0,-1,40321,1.5,'10'])('rejects invalid timeout duration %s',async(minutes)=>{const f=fixture();expect((await preview(f,command('timeout',{user:'303',minutes}))).content).toContain('Timeout cần');expect(f.calls).toHaveLength(0);});
 it('fails closed on malformed stored payload and unknown runtime errors',async()=>{const f=fixture(),p=await preview(f);f.db.sqlite.prepare("UPDATE bot_admin_actions SET payload='private-token malformed'").run();const r=await preview(f,click(idFrom(p)));expect(r.content).not.toContain('private-token');expect(mutations(f)).toHaveLength(0);});
 it('rejects contradictory guild identity fields',async()=>{const f=fixture(),c=command();c.user={id:'202'};expect((await preview(f,c)).content).toContain('danh tính');expect(f.calls).toHaveLength(0);});
 it('never mutates Discord when the matching pending audit row is missing',async()=>{const f=fixture(),p=await preview(f);f.db.sqlite.prepare('DELETE FROM bot_guild_audit').run();const r=await preview(f,click(idFrom(p)));expect(r.content).toContain('thiếu audit');expect(mutations(f)).toHaveLength(0);expect(f.db.sqlite.prepare('SELECT status FROM bot_admin_actions').get().status).toBe('pending');});
 it('sanitizes D1 failure and performs no mutation if claim audit cannot persist',async()=>{const f=fixture(),p=await preview(f);f.db.batch=async()=>{throw new Error('private-token SQL body');};const r=await preview(f,click(idFrom(p)));expect(r.content).not.toContain('private-token');expect(r.content).toContain('database');expect(mutations(f)).toHaveLength(0);});
 it('never reports audit success or replays if the audit row disappears after Discord mutation',async()=>{const f=fixture(),p=await preview(f);const original=f.fetcher;f.fetcher=vi.fn(async(url,options)=>{const response=await original(url,options);if(options.method!=='GET')f.db.sqlite.prepare('DELETE FROM bot_guild_audit').run();return response;});const r=await preview(f,click(idFrom(p)));expect(r.content).toContain('Không xác nhận được audit');expect(r.content).not.toContain('Discord đã xác nhận:');expect(r.content).not.toContain('Audit đã ghi');expect(r.content).toContain('Xác nhận đã dùng');expect(mutations(f)).toHaveLength(1);expect(f.db.sqlite.prepare('SELECT status FROM bot_admin_actions').get().status).toBe('executing');expect(f.db.sqlite.prepare('SELECT COUNT(*) n FROM bot_guild_audit').get().n).toBe(0);const replay=await preview(f,click(idFrom(p)));expect(replay.content).not.toContain('Discord đã xác nhận:');expect(mutations(f)).toHaveLength(1);});
 it('rechecks target hierarchy after preview',async()=>{const f=fixture(),p=await preview(f);f.members['303'].roles=['11'];expect((await preview(f,click(idFrom(p)))).content).toContain('phải cao hơn');expect(mutations(f)).toHaveLength(0);});
 it('requires the explicit actor guild permission even if bot has Administrator',async()=>{const f=fixture();f.roles.find(r=>r.id==='11').permissions=String(DiscordPermission.KICK_MEMBERS);expect((await preview(f,command('kick',{user:'303'}))).content).toContain('Xem trước');expect((await preview(f,command('ban',{user:'303'}))).content).toContain('thiếu quyền Discord');});
 it('recognizes actual Discord guild owner permission without inventing bot-manager rank',async()=>{const f=fixture();f.guild.owner_id='101';f.members['101'].roles=[];expect((await preview(f,command('kick',{user:'303'}))).content).toContain('Xem trước');f.guild.owner_id='404';expect((await preview(f,command('kick',{user:'303'},'404'))).content).toContain('do chủ bot cấp');});
 it('fails closed for malformed roles',async()=>{const f=fixture();f.roles[0].permissions='-1';expect((await preview(f)).content).toContain('role không hợp lệ');expect(mutations(f)).toHaveLength(0);});
});
describe('Discord admin REST boundaries',()=>{
 it('uses fixed HTTPS origin, timeout, and no redirects',async()=>{const fetcher=vi.fn(async()=>new Response('{}'));await new DiscordAdminREST('token',fetcher).request('GET','/users/@me');expect(fetcher.mock.calls[0][0]).toBe('https://discord.com/api/v10/users/@me');expect(fetcher.mock.calls[0][1]).toMatchObject({redirect:'error'});expect(fetcher.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);});
 it.each(['https://evil.test/','//evil.test','/../users/@me','/users/%2f','/users/@me?token=x'])('rejects dangerous path %s',async(path)=>{const fetcher=vi.fn();await expect(new DiscordAdminREST('token',fetcher).request('GET',path)).rejects.toThrow('path');expect(fetcher).not.toHaveBeenCalled();});
 it('does not disclose token on fetch errors',async()=>{await expect(new DiscordAdminREST('private-token',async()=>{throw new Error('private-token');}).request('GET','/users/@me')).rejects.toThrow('Discord không phản hồi');});
 it('bounds response size',async()=>{await expect(new DiscordAdminREST('token',async()=>new Response(' '.repeat(262145))).request('GET','/users/@me')).rejects.toThrow('vượt giới hạn');});
 it('sanitizes stream errors',async()=>{const stream=new ReadableStream({start(controller){controller.error(new Error('private-token'));}});await expect(new DiscordAdminREST('token',async()=>new Response(stream)).request('GET','/users/@me')).rejects.toThrow('Không đọc được');});
});
