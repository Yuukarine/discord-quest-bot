import {it,expect} from 'vitest';
import {RequestBudget,AI_JOB_LEASE_MS} from '../src/request-budget';
import {Conversations} from '../src/conversations';
import {PROVIDER_TIMEOUT_MS} from '../src/api-provider';
import {SQLiteD1} from './sqlite-d1.mjs';
it('keeps duplicate generation and session locks alive beyond the old lease and reclaims only after expiry',async()=>{
 const db=new SQLiteD1();try{
  const b=new RequestBudget(db),c=new Conversations(db),now=1_000_000;
  await b.admit('slow','333',false,new Date(now),{sessionKey:'session',epoch:null});
  expect(await b.claim('slow','generating',now)).toBe(true);expect(await c.lock('session','slow',now)).toBe(true);
  for(const elapsed of [250_000,610_000,AI_JOB_LEASE_MS]){
   expect(await b.claim('slow','generating',now+elapsed)).toBe(false);
   expect(await c.lock('session','slow',now+elapsed)).toBe(false);
  }
  expect(await b.claim('slow','generating',now+AI_JOB_LEASE_MS+1)).toBe(true);
  expect(await c.lock('session','slow',now+AI_JOB_LEASE_MS+1)).toBe(true);
  expect(await b.usage('333',new Date(now))).toBe(1);
  expect(PROVIDER_TIMEOUT_MS+60_000).toBeLessThan(AI_JOB_LEASE_MS);
  expect(AI_JOB_LEASE_MS).toBeLessThan(900_000);
 }finally{db.close();}
});
