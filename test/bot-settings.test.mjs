import { afterEach, describe, expect, it } from 'vitest';
import { getAIPolicy, handleSettingsInteraction, aiControlView } from '../src/bot-settings';
import { SQLiteD1 } from './sqlite-d1.mjs';
const dbs=[];
const env=()=>{const db=new SQLiteD1();dbs.push(db);return {BOT_OWNER_IDS:'101',LLM_USAGE_DB:db};};
afterEach(()=>{for(const db of dbs.splice(0))db.close();});
const command=(actor='101',guild='333',name='settings')=>({type:2,...(guild?{guild_id:guild,member:{user:{id:actor},permissions:'8'}}:{user:{id:actor}}),data:{name}});
const click=(actor,id,guild='333',type=3,extra={})=>({...command(actor,guild),type,data:{custom_id:id,...extra}});
const invoke=async(e,i)=>(await handleSettingsInteraction(i,e)).json();
const ids=r=>r.data.components.flatMap(x=>x.components).map(x=>x.custom_id);
const find=(r,action)=>ids(r).find(x=>x.startsWith(`settings:${action}:`));
const open=async e=>invoke(e,command());
async function set(e,action){const d=await open(e);const next=await invoke(e,click('101',find(d,action)));return invoke(e,click('101',find(next,'save')));}
async function pause(e){await invoke(e,command('101',null,'ai-control'));const d=await invoke(e,click('101','ai-control:pause',null));return invoke(e,click('101',ids(d)[0],null));}
describe('native guild AI settings',()=>{
 it('defaults AI on and memory off in guild; DM permits personal memory only',async()=>{
  const e=env();expect(await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333',channelId:'555'})).toEqual({allowed:true,memoryEnabled:false});
  expect(await getAIPolicy(e.LLM_USAGE_DB,{isDM:true})).toEqual({allowed:true,memoryEnabled:true});
  expect(await getAIPolicy(e.LLM_USAGE_DB,{})).toEqual({allowed:false,memoryEnabled:false});
 });
 it('only owner and appointed managers can open guild settings, never Discord Administrator alone',async()=>{
  const e=env();expect((await invoke(e,command('202'))).data.content).toContain('Discord Administrator');
  e.LLM_USAGE_DB.sqlite.prepare('INSERT INTO bot_managers VALUES (?, ?, ?)').run('202','101',Date.now());
  expect((await invoke(e,command('202'))).data.embeds[0].title).toContain('server');
  expect((await invoke(e,command('101',null))).data.content).toContain('chỉ dùng trong server');
 });
 it('rejects contradictory user/member identities and invalid guilds',async()=>{
  const e=env();const guild={...command(),user:{id:'101'}}, dm={...command('101',null),member:{user:{id:'101'}}};
  for(const i of [guild,dm])expect((await invoke(e,i)).data.content).toContain('Danh tính');
  expect((await invoke(e,{...command(),guild_id:''})).data.content).toContain('chỉ dùng trong server');
 });
 it('changes only draft until Save and keeps fixed quota/safety out of configuration',async()=>{
  const e=env(),a=await open(e);expect(JSON.stringify(a)).toContain('1.000');
  const b=await invoke(e,click('101',find(a,'memory')));
  expect((await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333'})).memoryEnabled).toBe(false);
  expect((await invoke(e,click('101',find(b,'save')))).data.content).toContain('Đã lưu');
  expect((await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333'})).memoryEnabled).toBe(true);
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT * FROM bot_managers').all()).toEqual([]);
 });
 it('makes replayed toggle and save no-ops',async()=>{
  const e=env(),a=await open(e),toggle=find(a,'ai'),b=await invoke(e,click('101',toggle));
  expect((await invoke(e,click('101',toggle))).data.content).toContain('đã cũ');
  const save=find(b,'save');await invoke(e,click('101',save));await invoke(e,click('101',save));
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT version, ai_enabled FROM bot_ai_settings WHERE scope_id=?').get('333')).toMatchObject({version:1,ai_enabled:0});
  expect(e.LLM_USAGE_DB.sqlite.prepare('SELECT actor_id,scope_id,version FROM bot_settings_audit').all()).toEqual([{actor_id:'101',scope_id:'333',version:1}]);
 });
 it('checks manager revocation again inside the atomic save, not only before loading the draft',async()=>{
  const e=env(),db=e.LLM_USAGE_DB;db.sqlite.prepare('INSERT INTO bot_managers VALUES (?, ?, ?)').run('202','101',Date.now());
  const a=await invoke(e,command('202')),b=await invoke(e,click('202',find(a,'ai'))),save=find(b,'save');
  const prepare=db.prepare.bind(db);db.prepare=sql=>{const stmt=prepare(sql);if(sql.startsWith('SELECT user_id FROM bot_managers')){const first=stmt.first.bind(stmt);stmt.first=async()=>{const result=await first();db.sqlite.prepare('DELETE FROM bot_managers').run();return result;};}return stmt;};
  expect((await invoke(e,click('202',save))).data.content).toContain('Chưa lưu');
  expect((await getAIPolicy(db,{guildId:'333'})).allowed).toBe(true);expect(db.sqlite.prepare('SELECT * FROM bot_settings_audit').all()).toEqual([]);
 });
 it('rejects forged nonces, actor/guild tampering, expiry and revoked managers',async()=>{
  const e=env();e.LLM_USAGE_DB.sqlite.prepare('INSERT INTO bot_managers VALUES (?, ?, ?)').run('202','101',Date.now());
  const a=await invoke(e,command('202')),id=find(a,'ai');
  expect((await invoke(e,click('101',id))).data.content).toContain('đã cũ');
  expect((await invoke(e,click('202',id,'444'))).data.content).toContain('đã cũ');
  expect((await invoke(e,click('202',`settings:ai:${'a'.repeat(32)}:0`))).data.content).toContain('đã cũ');
  e.LLM_USAGE_DB.sqlite.prepare('UPDATE bot_settings_drafts SET expires_at=0').run();
  expect((await invoke(e,click('202',id))).data.content).toContain('đã cũ');
  const next=await invoke(e,command('202'));e.LLM_USAGE_DB.sqlite.prepare('DELETE FROM bot_managers').run();
  expect((await invoke(e,click('202',find(next,'ai')))).data.content).toContain('Chỉ chủ bot');
 });
 it('rejects stale drafts instead of overwriting a newer save',async()=>{
  const e=env(),a=await open(e),b=await open(e);
  const changed=await invoke(e,click('101',find(a,'ai')));await invoke(e,click('101',find(changed,'save')));
  expect((await invoke(e,click('101',find(b,'save')))).data.content).toContain('Chưa lưu');
  expect((await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333'})).allowed).toBe(false);
 });
 it('Cancel consumes draft and Reload discards draft in favor of current persisted values',async()=>{
  const e=env(),a=await open(e);await invoke(e,click('101',find(a,'cancel')));
  expect((await invoke(e,click('101',find(a,'save')))).data.content).toContain('đã cũ');
  const b=await open(e),c=await invoke(e,click('101',find(b,'ai'))),reloaded=await invoke(e,click('101',find(c,'reload')));
  expect(reloaded.data.embeds[0].fields[0].value).toBe('Bật');
  expect((await invoke(e,click('101',find(c,'save')))).data.content).toContain('đã cũ');
 });
 it('channel modal validates IDs and applies exact allowlist scoped to the guild',async()=>{
  const e=env(),a=await open(e),modal=await invoke(e,click('101',find(a,'channels')));expect(modal.type).toBe(9);
  const submit=value=>click('101',modal.data.custom_id,'333',5,{components:[{components:[{custom_id:'channels',value}]}]});
  for(const value of ['abc','555; DROP TABLE bot_managers',Array.from({length:26},(_,i)=>String(i)).join(',')])expect((await invoke(e,submit(value))).data.content).toContain('25 Discord');
  const edited=await invoke(e,submit('555, 666 555'));await invoke(e,click('101',find(edited,'save')));
  expect((await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333',channelId:'555'})).allowed).toBe(true);
  expect((await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333',channelId:'777'})).allowed).toBe(false);
  expect((await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333'})).allowed).toBe(false);
  expect((await getAIPolicy(e.LLM_USAGE_DB,{guildId:'444',channelId:'777'})).allowed).toBe(true);
 });
 it('keeps corrupted persisted AI and memory flags fail-closed even with constraint checks disabled',async()=>{
  const e=env();await open(e);e.LLM_USAGE_DB.sqlite.exec('PRAGMA ignore_check_constraints=ON');
  e.LLM_USAGE_DB.sqlite.exec("UPDATE bot_ai_settings SET ai_enabled=2,memory_enabled=2 WHERE scope_id='333'");
  expect(await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333'})).toEqual({allowed:false,memoryEnabled:false});
  await aiControlView(e);e.LLM_USAGE_DB.sqlite.exec("UPDATE bot_ai_settings SET ai_enabled=2 WHERE scope_id='global'");
  expect(await getAIPolicy(e.LLM_USAGE_DB,{isDM:true})).toEqual({allowed:false,memoryEnabled:false});
 });
 it('throws rather than allowing AI on database or stored allowlist failure',async()=>{
  const e=env();e.LLM_USAGE_DB.sqlite.exec('DROP TABLE bot_ai_settings');
  await expect(getAIPolicy(e.LLM_USAGE_DB,{guildId:'333'})).rejects.toThrow();
  expect((await open(e)).data.content).toContain('Không đọc/lưu');
 });
 it('denies unsupported interaction types/actions and does not persist a draft',async()=>{
  const e=env(),a=await open(e);await invoke(e,click('101',find(a,'ai'),'333',5));
  expect((await getAIPolicy(e.LLM_USAGE_DB,{guildId:'333'})).allowed).toBe(true);
  expect((await invoke(e,click('101',find(a,'save'),'333',5))).data.content).toContain('đã cũ');
 });
});
describe('owner emergency AI pause',()=>{
 it('opens the same owner-only controls from a panel button',async()=>{
  const e=env();expect((await invoke(e,click('101','ai-control:open',null))).data.content).toContain('AI toàn bot');
  expect((await invoke(e,click('202','ai-control:open',null))).data.content).toContain('Chỉ chủ bot');
 });
 it('requires owner DM and explicit confirmation; manager and guild controls are denied',async()=>{
  const e=env();e.LLM_USAGE_DB.sqlite.prepare('INSERT INTO bot_managers VALUES (?, ?, ?)').run('202','101',Date.now());
  for(const p of [command('202',null,'ai-control'),command('101','333','ai-control')])expect((await invoke(e,p)).data.content).toContain('Chỉ chủ bot');
  await invoke(e,click('101','ai-control:pause',null));expect((await getAIPolicy(e.LLM_USAGE_DB,{isDM:true})).allowed).toBe(true);
  await pause(e);for(const ctx of [{isDM:true},{guildId:'333',channelId:'555'}])expect(await getAIPolicy(e.LLM_USAGE_DB,ctx)).toEqual({allowed:false,memoryEnabled:false});
  const d=await invoke(e,click('101','ai-control:resume',null));await invoke(e,click('101',ids(d)[0],null));
  expect((await getAIPolicy(e.LLM_USAGE_DB,{isDM:true})).allowed).toBe(true);
 });
 it('binds confirmations to owner, rejects stale/replayed confirmations, and permits cancellation',async()=>{
  const e=env();e.BOT_OWNER_IDS='101,102';const d=await invoke(e,click('101','ai-control:pause',null)),id=ids(d)[0];
  expect((await invoke(e,click('102',id,null))).data.content).toContain('đã cũ');
  await invoke(e,click('101',ids(d)[1],null));await invoke(e,click('101',id,null));
  expect((await getAIPolicy(e.LLM_USAGE_DB,{isDM:true})).allowed).toBe(true);
  const a=await invoke(e,click('101','ai-control:pause',null)),b=await invoke(e,click('101','ai-control:pause',null));
  await invoke(e,click('101',ids(a)[0],null));await invoke(e,click('101',ids(b)[0],null));await invoke(e,click('101',ids(a)[0],null));
  expect(e.LLM_USAGE_DB.sqlite.prepare("SELECT version FROM bot_ai_settings WHERE scope_id='global'").get().version).toBe(1);
 });
 it('does not expose config or accept guild settings actions through global namespace',async()=>{
  const e=env(),d=await invoke(e,click('101','ai-control:pause',null));
  expect((await invoke(e,click('101',ids(d)[0].replace(':confirm:',':memory:'),null))).data.content).toContain('đã cũ');
  expect(JSON.stringify(await aiControlView(e))).not.toContain('key');
 });
});
