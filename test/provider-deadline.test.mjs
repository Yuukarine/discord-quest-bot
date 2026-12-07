import {it,expect,vi,afterEach} from 'vitest';
import {APIProvider,PROVIDER_TIMEOUT_MS} from '../src/api-provider';
import {failureDetails} from '../src/failure-details';
import {createChannelMessage} from '../src/discord-rest';
const config={LLM_API_KEY:'synthetic-key',LLM_MODEL:'synthetic-model'};
function clock(){vi.useFakeTimers();vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{const c=new AbortController();setTimeout(()=>c.abort(new DOMException('synthetic','TimeoutError')),ms);return c.signal;});}
afterEach(()=>{vi.clearAllTimers();vi.useRealTimers();vi.restoreAllMocks();});
it('accepts a twenty-second long answer once and sends every Discord chunk without truncating',async()=>{
 clock();const text='x'.repeat(20_000),fetcher=vi.fn((_url,init)=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>resolve(Response.json({choices:[{message:{content:text},finish_reason:'stop'}]})),20_000);init.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(init.signal.reason);},{once:true});}));
 const pending=new APIProvider(config,fetcher,async()=>{}).complete({prompt:'synthetic'});await vi.advanceTimersByTimeAsync(20_000);const output=await pending;expect(output).toBe(text);expect(fetcher).toHaveBeenCalledOnce();
 const discord=vi.fn(async()=>new Response(null,{status:204}));await createChannelMessage('444',output,'fake-token',discord,'fixed-key');
 const chunks=discord.mock.calls.map(([,init])=>JSON.parse(init.body));expect(chunks.length).toBeGreaterThan(1);expect(chunks.every(x=>x.content.length<=2000)).toBe(true);expect(chunks.map(x=>x.content).join('')).toBe(text);expect(chunks.every(x=>x.allowed_mentions.parse.length===0)).toBe(true);
});
it.each(['headers','body'])('bounds stalled %s within the shared generation window and classifies timeout without private text',async phase=>{
 clock();const fetcher=vi.fn((_url,init)=>phase==='headers'?new Promise((_res,rej)=>init.signal.addEventListener('abort',()=>rej(init.signal.reason),{once:true})):Promise.resolve(new Response(new ReadableStream({start(c){init.signal.addEventListener('abort',()=>c.error(init.signal.reason),{once:true});}}))));
 const pending=new APIProvider(config,fetcher,async()=>{}).complete({prompt:'PRIVATE'}).catch(e=>e);await vi.runAllTimersAsync();const error=await pending;expect(error).toBeInstanceOf(Error);expect(fetcher).toHaveBeenCalledOnce();expect(failureDetails(error)).toEqual({failure:'provider_timeout'});expect(PROVIDER_TIMEOUT_MS).toBe(780_000);
});
it.each([['length','provider_truncated',3],['oversize','provider_response_too_large',1],['network','provider_network',3]])('reports fixed %s reason, preserving retry and technical size bounds',async(kind,failure,count)=>{
 const fetcher=vi.fn(async()=>{if(kind==='network')throw new TypeError('PRIVATE_KEY');return kind==='oversize'?new Response('x'.repeat(262_145)):Response.json({choices:[{message:{content:'partial'},finish_reason:'length'}]});});
 const error=await new APIProvider(config,fetcher,async()=>{}).complete({prompt:'PRIVATE'}).catch(e=>e);expect(failureDetails(error)).toEqual({failure});expect(fetcher).toHaveBeenCalledTimes(count);expect(JSON.stringify(failureDetails(error))).not.toContain('PRIVATE');
});

 it.each([70_000,170_000,220_700])('accepts a complete slow answer after %i ms in one call',async delay=>{
 clock();const text='x'.repeat(20_000),fetcher=vi.fn((_url,init)=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>resolve(Response.json({choices:[{message:{content:text},finish_reason:'stop'}]})),delay);init.signal.addEventListener('abort',()=>{clearTimeout(timer);reject(init.signal.reason);},{once:true});}));
 const pending=new APIProvider(config,fetcher,async()=>{}).complete({prompt:'synthetic'});await vi.advanceTimersByTimeAsync(delay);expect(await pending).toBe(text);expect(fetcher).toHaveBeenCalledOnce();
});
