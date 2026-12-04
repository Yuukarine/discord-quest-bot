import {afterEach,expect,it,vi} from 'vitest';
import {createChannelMessage,editWebhookResponse,DELIVERY_DEADLINE_MS} from '../src/discord-rest';
afterEach(()=>vi.restoreAllMocks());
it.each(['channel','webhook'])('bounds total %s delivery and does not silently shorten output',async target=>{
 let now=1000;vi.spyOn(Date,'now').mockImplementation(()=>now);
 const calls=[],fetcher=vi.fn(async(_url,options)=>{calls.push(options);now+=31_000;return new Response(null,{status:204});});
 const content='A'.repeat(6500);
 const task=target==='channel'?createChannelMessage('444',content,'fixture',fetcher,'nonce'):editWebhookResponse('222','fixture',content,fetcher);
 await expect(task).rejects.toThrow('deadline');expect(fetcher).toHaveBeenCalledTimes(2);
 expect(calls.every(x=>x.signal instanceof AbortSignal)).toBe(true);expect(DELIVERY_DEADLINE_MS).toBe(60_000);
});
