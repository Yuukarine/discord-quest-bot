import {describe,it,expect,vi} from 'vitest';
import {APIProvider} from '../src/api-provider';
import {failureDetails} from '../src/failure-details';
const config={LLM_API_KEY:'PRIVATE_CREDENTIAL',LLM_MODEL:'synthetic'};
async function fail(make,format='chat/completions'){
 const fetcher=vi.fn(async()=>make());
 const error=await new APIProvider({...config,LLM_API_FORMAT:format},fetcher,async()=>{}).complete({prompt:'PRIVATE_PROMPT'}).catch(e=>e);
 expect(error).toBeInstanceOf(Error);
 const detail=failureDetails(error);expect(JSON.stringify(detail)).not.toContain('PRIVATE');return {detail,fetcher,error};
}
describe('invalid response metadata without raw content',()=>{
 it('distinguishes malformed SSE data from JSON without accepting or retrying a partial stream',async()=>{
  const {detail,fetcher}=await fail(()=>new Response('data: {"PRIVATE_BODY":"PRIVATE_KEY"\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream; charset=utf-8'}}));
  expect(detail).toMatchObject({failure:'invalid_provider_response',provider_reason:'malformed_stream',response_type:'sse',sse_framing:1,provider_format:'chat/completions',provider_http_status:200});expect(detail.response_bytes).toBeGreaterThan(0);expect(fetcher).toHaveBeenCalledOnce();
 });
 it.each([['text/html','html'],['text/plain','text'],['application/private-key','other']])('classifies %s without logging header values or body',async(type,kind)=>{
  const {detail}=await fail(()=>new Response('<PRIVATE_BODY>',{headers:{'Content-Type':type}}));
  expect(detail).toMatchObject({provider_reason:'malformed_json',response_type:kind,sse_framing:0});
 });
 it('distinguishes an HTTP200 JSON error envelope and retains only a numeric provider code',async()=>{
  const {detail}=await fail(()=>Response.json({error:{code:88,message:'PRIVATE_BODY_KEY'}}));
  expect(detail).toMatchObject({provider_reason:'invalid_text',provider_http_status:200,response_type:'json',json_kind:'object',error_envelope:1,provider_code:88,choice_count:0,text_kind:'absent'});
 });
 it('does not expose an upstream string error code',async()=>{
  const {detail}=await fail(()=>Response.json({error:{code:'PRIVATE_KEY',message:'PRIVATE'}}));expect(detail.provider_code).toBeUndefined();
 });
 it('reports missing body separately from malformed JSON',async()=>{
  const {detail}=await fail(()=>new Response(null,{status:204}));expect(detail).toMatchObject({provider_reason:'missing_body',provider_http_status:204,response_type:'absent'});
 });
 it('reports null envelope without promoting it into a valid answer',async()=>{
  const {detail}=await fail(()=>Response.json(null));expect(detail).toMatchObject({provider_reason:'invalid_envelope',json_kind:'null'});
 });
 it('detects reasoning-only responses but never exposes reasoning as an answer or a log',async()=>{
  const {detail}=await fail(()=>Response.json({choices:[{message:{content:'',reasoning_content:'PRIVATE_REASONING'},finish_reason:'stop'}]}));
  expect(detail).toMatchObject({provider_reason:'invalid_text',reasoning_present:1,text_kind:'string',text_chars:0,finish_kind:'stop'});
 });
 it('identifies structured content without logging or changing acceptance',async()=>{
  const {detail}=await fail(()=>Response.json({choices:[{message:{content:[{type:'text',text:'PRIVATE_BODY'}]},finish_reason:'stop'}]}));
  expect(detail).toMatchObject({provider_reason:'invalid_text',text_kind:'array'});expect(detail.text_chars).toBeUndefined();
 });
 it('identifies the existing suffix-marker rejection without silently stripping output',async()=>{
  const {detail}=await fail(()=>Response.json({choices:[{message:{content:'PRIVATE_EXAMPLE\nEOF'},finish_reason:'stop'}]}));
  expect(detail).toMatchObject({provider_reason:'invalid_text',transport_marker_suffix:1,text_kind:'string'});
 });
 it('maps arbitrary finish reasons to a fixed enum',async()=>{
  const {detail}=await fail(()=>Response.json({choices:[{message:{content:null},finish_reason:'PRIVATE_KEY'}]}));expect(detail.finish_kind).toBe('other');
 });
 it('recognizes invalid text parts in native messages without leaking their data',async()=>{
  const {detail}=await fail(()=>Response.json({content:[{type:'text',text:{PRIVATE_KEY:'PRIVATE'}}]}),'messages');expect(detail).toMatchObject({provider_reason:'invalid_text_part',provider_format:'messages'});
 });
 it('recognizes malformed JSON-mode output separately',async()=>{
  const fetcher=vi.fn(async()=>Response.json({choices:[{message:{content:'PRIVATE_INVALID_JSON'},finish_reason:'stop'}]}));
  const error=await new APIProvider(config,fetcher,async()=>{}).complete({prompt:'PRIVATE',jsonMode:true}).catch(e=>e);
  expect(failureDetails(error)).toMatchObject({provider_reason:'invalid_json_content'});expect(JSON.stringify(failureDetails(error))).not.toContain('PRIVATE');
 });
 it.each([
  ['chat/completions',{choices:[{message:{content:'complete answer'},finish_reason:'stop'}]}],
  ['responses',{output_text:'complete answer'}],['messages',{content:[{type:'text',text:'complete answer'}]}],
 ])('keeps valid %s acceptance and call count unchanged',async(format,body)=>{
  const fetcher=vi.fn(async()=>Response.json(body));expect(await new APIProvider({...config,LLM_API_FORMAT:format},fetcher,async()=>{}).complete({prompt:'PRIVATE'})).toBe('complete answer');expect(fetcher).toHaveBeenCalledOnce();
 });
 it('keeps refusal and truncation behavior unchanged',async()=>{
  const r=await fail(()=>Response.json({choices:[{message:{refusal:'PRIVATE_REFUSAL'},finish_reason:'content_filter'}]}));expect(r.error.message).toBe('LLM safety refusal');expect(r.fetcher).toHaveBeenCalledOnce();
  const t=await fail(()=>Response.json({choices:[{message:{content:'PRIVATE_PARTIAL'},finish_reason:'length'}]}));expect(t.detail).toEqual({failure:'provider_truncated'});expect(t.fetcher).toHaveBeenCalledTimes(3);
 });
 it('allowlists diagnostics even on a poisoned local error object',()=>{
  const e=Object.assign(new Error('Invalid LLM text response'),{providerDiagnostics:{response_type:'PRIVATE_KEY',provider_format:'PRIVATE',json_kind:'PRIVATE',text_kind:'PRIVATE',finish_kind:'PRIVATE',provider_code:'PRIVATE',provider_http_status:999,response_bytes:Infinity,text_chars:-1,sse_framing:'PRIVATE',raw:'PRIVATE',prompt:'PRIVATE',headers:'PRIVATE'}});
  expect(failureDetails(e)).toEqual({failure:'invalid_provider_response',provider_reason:'invalid_text'});
 });
});
