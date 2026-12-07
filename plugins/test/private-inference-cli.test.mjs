// Topping up the operator's Private Inference balance from its Base wallet, against a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Wallet,verifyTypedData} from 'ethers';
import {topUpPrivateInference,authorizationUsedOnBase,TOP_UP_TYPES} from '../private-inference-topup.mjs';

const KEY='pi_synthetic_test_key_not_real',wallet=new Wallet('0x'+'11'.repeat(32)),USDC='0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',PAY_TO='0x00000000000000000000000000000000000000AA';
const b64=v=>Buffer.from(JSON.stringify(v)).toString('base64');
const offer=(extra={})=>({scheme:'exact',network:'eip155:8453',asset:USDC,amount:'5000000',payTo:PAY_TO,maxTimeoutSeconds:300,extra:{name:'USD Coin',version:'2'},...extra});
async function fixture({accepts=[offer()],answers=[],used=false}={}){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pi-topup-')),journalPath=path.join(dir,'top-up.json'),paid=[],asked=[];let clock=1800000000;
 const fetchImpl=async(url,init)=>{
  const h=new Headers(init.headers);assert.equal(init.redirect,'error');assert.equal(h.get('authorization'),'Bearer '+KEY);
  const u=new URL(url);assert.equal(u.origin+u.pathname,'https://privateinference.gg/v1/session/fund');asked.push(u.search);
  if(!h.get('payment-signature'))return new Response('{}',{status:402,headers:{'payment-required':b64({x402Version:2,resource:{url:'r'},accepts})}});
  paid.push(h.get('payment-signature'));const next=answers.shift()??{};if(next.throws)throw next.throws;
  return new Response(JSON.stringify(next.body??{available:5100000}),{status:next.status??200,headers:next.status?{}:{'payment-response':b64({transaction:'0x'+'ab'.repeat(32),network:'eip155:8453'})}});
 };
 const run=(options={})=>topUpPrivateInference({apiKey:KEY,privateKey:'0x'+'11'.repeat(32),usd:5,maxUsd:5,journalPath,fetchImpl,now:()=>clock,authorizationUsed:async()=>used,...options});
 return {run,paid,asked,journalPath,later:s=>{clock+=s;},exists:()=>fs.access(journalPath).then(()=>true,()=>false)};
}

test('one command pays the quoted USDC on Base and reports the new balance',async()=>{
 const x=await fixture();const r=await x.run();
 assert.deepEqual(r,{status:'complete',amountUsd:5,balanceUsd:5.1,transaction:'0x'+'ab'.repeat(32)});
 const p=JSON.parse(Buffer.from(x.paid[0],'base64').toString());assert.equal(p.x402Version,2);assert.deepEqual(p.accepted,offer());
 const a=p.payload.authorization;assert.equal(a.to,PAY_TO);assert.equal(a.value,'5000000');assert.equal(a.from,wallet.address);
 assert.equal(verifyTypedData({name:'USD Coin',version:'2',chainId:8453,verifyingContract:USDC},TOP_UP_TYPES,a,p.payload.signature),wallet.address);
 assert.equal(await x.exists(),false);assert.deepEqual(x.asked,['?usd=5','?usd=5']);
});

test('a quote above the limit, on another chain, for another token or malformed is never signed',async()=>{
 for(const bad of [{amount:'5000001'},{network:'eip155:1'},{asset:PAY_TO},{amount:'0'},{payTo:'x'},{maxTimeoutSeconds:99999},{extra:{deposit:'split'}}]){
  const x=await fixture({accepts:[offer(bad)]});await assert.rejects(x.run(),undefined,JSON.stringify(bad));assert.equal(x.paid.length,0);assert.equal(await x.exists(),false);
 }
 const x=await fixture();await assert.rejects(x.run({usd:6}),/limit/);await assert.rejects(x.run({usd:-1}),/amount/i);assert.equal(x.paid.length,0);
});

test('a lost answer: running it again sends the same signed payment, never a second one',async()=>{
 const x=await fixture({answers:[{throws:TypeError('lost')},{}]});
 await assert.rejects(x.run(),/again/);assert.equal(await x.exists(),true);assert.equal((await fs.stat(x.journalPath)).mode&0o077,0);
 assert.equal((await x.run()).status,'complete');assert.equal(x.paid.length,2);assert.equal(x.paid[0],x.paid[1]);assert.equal(await x.exists(),false);
});

test('a refused payment is kept until it can no longer be taken; then a new one may start',async()=>{
 const x=await fixture({answers:[{status:402,body:{error:{code:'payment_rejected'}}},{status:402,body:{error:{code:'payment_rejected'}}},{}]});
 await assert.rejects(x.run(),/payment_rejected/);await assert.rejects(x.run(),/payment_rejected/);assert.equal(x.paid[0],x.paid[1]);
 x.later(1000);assert.equal((await x.run()).status,'complete');assert.notEqual(x.paid[2],x.paid[0]);
});

test('an expired payment that Base did take is never paid twice',async()=>{
 const x=await fixture({answers:[{throws:TypeError('lost')}],used:true});await assert.rejects(x.run());x.later(1000);
 await assert.rejects(x.run(),/already taken/);assert.equal(x.paid.length,1);assert.equal(await x.exists(),true);
});

test('a saved payment is sent only for the account, wallet and amount it was made for',async()=>{
 for(const other of [{apiKey:'pi_another_synthetic_key_000'},{privateKey:'0x'+'22'.repeat(32)},{usd:4}]){
  const x=await fixture({answers:[{throws:TypeError('lost')}]});await assert.rejects(x.run());
  await assert.rejects(x.run(other),/unfinished top-up/);assert.equal(x.paid.length,1);assert.equal(await x.exists(),true);
 }
});

test('whether Base took a payment is read at a final block past its expiry; an RPC error never shows the URL',async()=>{
 const a={from:wallet.address,nonce:'0x'+'cd'.repeat(32),validBefore:'1000'},url='https://rpc.example/secret-key';
 const rpc=(timestamp,taken)=>{const seen=[];return {seen,provider:{getNetwork:async()=>({chainId:8453n}),getBlock:async tag=>{seen.push(tag);return {number:77,timestamp};},call:async tx=>{seen.push(tx.blockTag);return '0x'+(taken?'1':'0').padStart(64,'0');},destroy(){}}};};
 for(const taken of [true,false]){const r=rpc(1001,taken);assert.equal(await authorizationUsedOnBase(a,url,r.provider),taken);assert.deepEqual(r.seen,['finalized',77]);}
 await assert.rejects(authorizationUsedOnBase(a,url,rpc(1000,false).provider),/not final/);
 const broken={getNetwork:async()=>{throw Error('403 '+url);},destroy(){}};const e=await authorizationUsedOnBase(a,url,broken).catch(e=>e);
 assert.match(e.message,/BASE_RPC_URL/);assert.doesNotMatch(e.stack,/secret-key/);
});

test('a payment already credited counts as done; two runs at once do not both pay',async()=>{
 const x=await fixture({answers:[{throws:TypeError('lost')},{status:409,body:{error:{code:'duplicate_payment'}}}]});
 await assert.rejects(x.run());assert.equal((await x.run()).status,'already-credited');assert.equal(await x.exists(),false);
 const y=await fixture();const both=await Promise.allSettled([y.run(),y.run()]);assert.equal(both.filter(r=>r.status==='fulfilled').length,1);assert.equal(y.paid.length,1);
});

test('neither the wallet key nor the API key reaches an error',async()=>{
 const x=await fixture({answers:[{throws:TypeError('lost '+KEY+' '+'11'.repeat(32))}]});const e=await x.run().catch(e=>e);
 assert.doesNotMatch(String(e.stack)+String(e.cause??''),/pi_synthetic|(11){32}/);
});
