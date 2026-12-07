import { describe, it, expect } from 'vitest';
import { failureDetails, httpFailure } from '../src/failure-details';
describe('bounded private upstream diagnostics', () => {
 it('keeps only numeric Discord status/code, never validation messages or tokens', async () => {
  const e = await httpFailure(Response.json({code:50013,message:'PRIVATE_TOKEN',errors:{content:'PRIVATE_CHAT'}},{status:403}), 'discord');
  expect(failureDetails(e)).toEqual({upstream:'discord',http_status:403,upstream_code:50013});
  expect(JSON.stringify(e)).not.toMatch(/PRIVATE/);
 });
 it('recognizes numeric nested provider codes but omits arbitrary string codes', async () => {
  expect(failureDetails(await httpFailure(Response.json({error:{code:401,message:'PRIVATE'}},{status:401}), 'llm'))).toEqual({upstream:'llm',http_status:401,upstream_code:401});
  expect(failureDetails(await httpFailure(Response.json({error:{code:'PRIVATE_KEY'}},{status:400}), 'llm'))).toEqual({upstream:'llm',http_status:400});
 });
 it.each([new Response('not JSON',{status:502}),new Response(null,{status:503}),new Response('x'.repeat(9000),{status:500})])('preserves status even for malformed or oversized error bodies',async response=>{
  expect(failureDetails(await httpFailure(response,'llm'))).toEqual({upstream:'llm',http_status:response.status});
 });
 it('caps streamed envelopes and cancels without keeping oversized private values',async()=>{
  let cancelled=false;
  const stream=new ReadableStream({pull(c){c.enqueue(new TextEncoder().encode('PRIVATE'.repeat(2000)));},cancel(){cancelled=true;}});
  const e=await httpFailure(new Response(stream,{status:502}),'llm');
  expect(cancelled).toBe(true);expect(failureDetails(e)).toEqual({upstream:'llm',http_status:502});
 });
 it.each([new Error('PRIVATE_API_KEY'),{message:'PRIVATE_CHAT'},null])('never copies unknown error details',e=>{
  expect(failureDetails(e)).toEqual({failure:'unknown'});
 });
 it('classifies known failures with fixed labels',()=>{
  expect(failureDetails(new SyntaxError('PRIVATE'))).toEqual({failure:'invalid_json'});
  expect(failureDetails(new Error('LLM network or timeout failure'))).toEqual({failure:'network_or_timeout'});
 });
});
