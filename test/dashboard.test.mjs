import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleDashboardInteraction } from '../src/dashboard';
import { SQLiteD1 } from './sqlite-d1.mjs';
const dbs=[];
afterEach(()=>{dbs.splice(0).forEach(db=>db.close());vi.restoreAllMocks();});
function setup(){const db=new SQLiteD1();dbs.push(db);return {BOT_OWNER_IDS:'101',LLM_USAGE_DB:db};}
const event=(actor='101',guild=null,custom)=>({type:custom?3:2,...(guild?{guild_id:guild,member:{user:{id:actor}}}:{user:{id:actor}}),data:custom?{custom_id:custom}:{name:'dashboard'}});
const call=async(e,i)=>(await handleDashboardInteraction(i,e)).json();
const insert=(e,scope,key,age=0,status='completed',outcome='answered')=>{
 const db=e.LLM_USAGE_DB.sqlite,now=Date.now()-age;
 db.prepare('INSERT OR IGNORE INTO daily_ai_requests(guild_id,day) VALUES (?,?)').run(scope,'2026-12-05');
 db.prepare('INSERT INTO ai_jobs(request_key,guild_id,day,exempt,created_at,status,outcome,finished_at,content) VALUES (?,?,?,1,?,?,?,?,?)')
  .run(key,scope,'2026-12-05',now,status,outcome,status==='completed'?now+20:null,'PRIVATE answer fixture never visible');
};
const buttons=r=>r.data.components.flatMap(x=>x.components);
describe('metadata-only native dashboard',()=>{
 it('denies users and manager DM; owner DM and owner-appointed manager server are accepted',async()=>{
  const e=setup();e.LLM_USAGE_DB.sqlite.prepare('INSERT INTO bot_managers VALUES (?,?,?)').run('202','101',0);
  for(const i of [event('303'),event('303','333'),event('202')])expect((await call(e,i)).data.content).toContain('chỉ dành cho owner');
  expect((await call(e,event())).data.content).toContain('Dashboard metadata');
  expect((await call(e,event('202','333'))).data.content).toContain('Server 333');
 });
 it('DM inventory includes only recently observed guilds, never old or DM scopes',async()=>{
  const e=setup();insert(e,'333','recent');insert(e,'444','stale',49*60*60_000);insert(e,'dm:101','dm');
  const r=await call(e,event());expect(r.data.content).toContain('Server 333');expect(r.data.content).not.toContain('Server 444');expect(r.data.content).not.toContain('dm:101');
  expect(r.data.content).toContain('server có job trong 48h');expect(r.data.allowed_mentions).toEqual({parse:[]});expect(r.data.flags).toBe(64);
 });
 it('pages owner inventory by five scopes with actor-bound previous/next buttons',async()=>{
  const e=setup();for(let i=1;i<=7;i++)insert(e,String(300+i),`job${i}`);
  const first=await call(e,event());expect(first.data.content).toContain('Server 301');expect(first.data.content).toContain('Server 305');expect(first.data.content).not.toContain('Server 306');
  expect(buttons(first).map(x=>x.custom_id)).toEqual(['dashboard:101:1']);
  const second=await call(e,event('101',null,buttons(first)[0].custom_id));expect(second.data.content).toContain('Server 306');expect(second.data.content).toContain('Server 307');expect(second.data.content).not.toContain('Server 301');
  expect(buttons(second).map(x=>x.custom_id)).toEqual(['dashboard:101:0']);
  e.BOT_OWNER_IDS='101,102';expect((await call(e,event('102',null,'dashboard:101:1'))).data.content).toContain('không dành cho bạn');
 });
 it('server view never reveals another guild and has no global paging for managers',async()=>{
  const e=setup();e.LLM_USAGE_DB.sqlite.prepare('INSERT INTO bot_managers VALUES (?,?,?)').run('202','101',0);
  insert(e,'333','own');insert(e,'444','other');
  const r=await call(e,event('202','333','dashboard:202:1'));expect(r.data.content).toContain('Server 333');expect(r.data.content).not.toContain('Server 444');expect(buttons(r)).toEqual([]);
 });
 it('does not expose contents or credentials, and correctly counts metadata categories',async()=>{
  const e=setup();e.LLM_API_KEY='SECRET-fixture-provider-key';e.DISCORD_BOT_TOKEN='SECRET-fixture-bot-token';
  insert(e,'333','answer');insert(e,'333','blocked',0,'completed','blocked_input');insert(e,'333','failed',0,'completed','guard_unavailable');insert(e,'333','paused',0,'completed','paused');insert(e,'333','queued',0,'queued',null);
  const r=await call(e,event('101','333'));const text=JSON.stringify(r);
  expect(text).toContain('5 nhận; 1 chờ/xử lý; 4 đóng; 1 lỗi');expect(text).toContain('1 từ chối/chặn; 1 dừng');expect(text).toContain('20ms');
  for(const secret of ['PRIVATE answer fixture',e.LLM_API_KEY,e.DISCORD_BOT_TOKEN])expect(text).not.toContain(secret);
 });
 it('checks current role on every component and rejects malformed or foreign actor button IDs',async()=>{
  const e=setup();e.LLM_USAGE_DB.sqlite.prepare('INSERT INTO bot_managers VALUES (?,?,?)').run('202','101',0);
  for(const custom of ['dashboard:101:0','dashboard:202:-1','dashboard:202:100000','dashboard:202:0:extra'])expect((await call(e,event('202','333',custom))).data.content).toContain('không dành cho bạn');
  e.LLM_USAGE_DB.sqlite.prepare('DELETE FROM bot_managers').run();expect((await call(e,event('202','333','dashboard:202:0'))).data.content).toContain('chỉ dành cho owner');
 });
 it('rejects contradictory identities, malformed guild IDs and database failures without leaking details',async()=>{
  const e=setup();for(const i of [{...event(),member:{user:{id:'101'}}},{...event('101','333'),user:{id:'101'}},event('not-an-id')])expect((await call(e,i)).data.content).toContain('Không xác minh');
  expect((await call(e,event('101','not-a-guild'))).data.content).toContain('Server không hợp lệ');
  e.LLM_USAGE_DB.sqlite.exec('DROP TABLE ai_jobs');const r=await call(e,event());expect(r.data.content).toContain('chưa đọc được');expect(JSON.stringify(r)).not.toContain('SQLITE');
 });
});
