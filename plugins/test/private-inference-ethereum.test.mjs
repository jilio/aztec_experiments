// Topping up the operator's Private Inference balance with one USDC deposit from Ethereum, against stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Transaction,Wallet,verifyTypedData} from 'ethers';
import {topUpFromEthereum,ETHEREUM,DEPOSIT_TYPES,ROUTER_ABI,TOKEN_ABI} from '../private-inference-ethereum.mjs';

const KEY='pi_synthetic_test_key_not_real',PRIVATE='0x'+'11'.repeat(32),wallet=new Wallet(PRIVATE),PAY_TO='0x'+'bb'.repeat(32);
const b64=v=>Buffer.from(JSON.stringify(v)).toString('base64'),unb64=v=>JSON.parse(Buffer.from(v,'base64').toString());
const args=(over={})=>({amount:'5000000',aztecRecipient:'0x'+'0'.repeat(64),secretHash:'0x'+'5'.repeat(64),isPrivate:true,nonce:'515',deadline:'1800001800',...over});
const request=(over={})=>({chainId:1,usdc:ETHEREUM.usdc,permit2:ETHEREUM.permit2,router:ETHEREUM.router,amount:'5000000',typedData:'{"not":"signed"}',args:args(),...over});
const offer=(over={})=>({scheme:'exact',network:'eip155:1',asset:ETHEREUM.usdc,amount:'5000000',payTo:PAY_TO,maxTimeoutSeconds:1500,extra:{nonce:'split_1',deposit:'split'},...over});

async function fixture({accepts=[offer()],asked=request(),answers=[],allowance=10n**30n,usdc=10n**9n,eth=10n**18n,gasPrice=10n**9n,chainId=1n}={}){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pi-eth-')),journalPath=path.join(dir,'top-up.json');
 const paid=[],prepared=[],sent=[],seen={lost:false,status:1,mine:true,used:false,finalized:1800000000};let clock=1800000000,nonce=7;
 const fetchImpl=async(url,init)=>{
  const h=new Headers(init.headers),u=new URL(url);assert.equal(init.redirect,'error');assert.equal(h.get('authorization'),'Bearer '+KEY);assert.equal(u.origin+u.pathname,'https://privateinference.gg/v1/session/fund');
  if(h.get('x-402-prepare')){prepared.push(unb64(h.get('x-402-prepare')));return new Response('{}',{status:402,headers:{'payment-required':b64({x402Version:2,resource:{url:'r'},accepts:[offer({extra:{nonce:'split_1',deposit:'split',request:asked}})]})}});}
  if(!h.get('payment-signature'))return new Response('{}',{status:402,headers:{'payment-required':b64({x402Version:2,resource:{url:'r'},accepts})}});
  paid.push(unb64(h.get('payment-signature')));const next=answers.shift()??{};if(next.throws)throw next.throws;
  return new Response(JSON.stringify(next.body??{available:5100000}),{status:next.status??200});
 };
 const provider={
  getNetwork:async()=>({chainId}),getBalance:async()=>eth,getTransactionCount:async(_,tag)=>tag==='latest'&&!seen.mine?7:nonce,getFeeData:async()=>({maxFeePerGas:gasPrice,maxPriorityFeePerGas:1n}),estimateGas:async()=>100000n,
  call:async tx=>{const name=TOKEN_ABI.parseTransaction({data:tx.data})?.name;
   if(name==='balanceOf')return TOKEN_ABI.encodeFunctionResult(name,[usdc]);if(name==='allowance')return TOKEN_ABI.encodeFunctionResult(name,[allowance]);
   assert.equal(tx.to,ETHEREUM.permit2);assert.equal(tx.blockTag,99);return TOKEN_ABI.encodeFunctionResult('nonceBitmap',[seen.used?1n<<3n:0n]);},
  broadcastTransaction:async raw=>{const t=Transaction.from(raw);if(sent.some(s=>s.hash===t.hash))throw Error('already known');sent.push(t);nonce=Math.max(nonce,t.nonce+1);if(t.to===ETHEREUM.usdc)allowance=10n**30n;if(seen.lost)throw Error('lost https://rpc/secret');return {hash:t.hash};},
  getTransactionReceipt:async hash=>seen.mine&&sent.some(s=>s.hash===hash)?{status:seen.status,blockNumber:seen.block??90}:null,
  getBlock:async tag=>{assert.equal(tag,'finalized');return {number:99,timestamp:seen.finalized};},destroy(){},
 };
 const run=(options={})=>topUpFromEthereum({apiKey:KEY,privateKey:PRIVATE,usd:5,maxUsd:5,journalPath,fetchImpl,provider,now:()=>clock,sleep:async()=>{clock+=5;},waitS:60,...options});
 const deposits=()=>sent.filter(t=>t.to===ETHEREUM.router);
 return {run,paid,prepared,sent,seen,deposits,journalPath,later:s=>{clock+=s;},exists:()=>fs.access(journalPath).then(()=>true,()=>false)};
}

test('one deposit into the bridge tops up the balance; the permit is built here, not taken from the server',async()=>{
 const x=await fixture();const r=await x.run();
 assert.deepEqual(r,{status:'complete',amountUsd:5,balanceUsd:5.1,transaction:x.sent[0].hash});assert.equal(x.sent.length,1);
 assert.deepEqual(x.prepared,[{nonce:'split_1',senderAddress:wallet.address}]);
 const d=ROUTER_ABI.parseTransaction({data:x.sent[0].data}).args,a=args();assert.equal(x.sent[0].chainId,1n);assert.equal(x.sent[0].value,0n);
 assert.deepEqual([...d].slice(0,6).map(String),[a.amount,a.aztecRecipient,a.secretHash,'true',a.nonce,a.deadline]);
 assert.equal(verifyTypedData({name:'Permit2',chainId:1,verifyingContract:ETHEREUM.permit2},DEPOSIT_TYPES,{permitted:{token:ETHEREUM.usdc,amount:a.amount},spender:ETHEREUM.router,nonce:a.nonce,deadline:a.deadline,
  witness:{aztecRecipient:a.aztecRecipient,secretHash:a.secretHash,isPrivate:true}},d[6]),wallet.address);
 assert.deepEqual(x.paid[0].payload,{txHash:x.sent[0].hash});assert.equal(x.paid[0].accepted.extra.nonce,'split_1');assert.equal(await x.exists(),false);
});

test('a wallet that has not used Permit2 allows it first, once',async()=>{
 const x=await fixture({allowance:0n});await x.run();assert.deepEqual(x.sent.map(t=>t.to),[ETHEREUM.usdc,ETHEREUM.router]);
 const a=TOKEN_ABI.parseTransaction({data:x.sent[0].data});assert.equal(a.name,'approve');assert.equal(a.args[0],ETHEREUM.permit2);
 await x.run();assert.equal(x.sent.filter(t=>t.to===ETHEREUM.usdc).length,1);
});

test('nothing is sent for another contract, chain, amount, recipient or permit than this bridge\'s',async()=>{
 const other='0x00000000000000000000000000000000000000AA';
 for(const bad of [{router:other},{usdc:other},{permit2:other},{chainId:11155111},{amount:'6000000'},{args:args({amount:'6000000'})},{args:args({isPrivate:false})},{args:args({aztecRecipient:'0x'+'1'.repeat(64)})},{args:args({secretHash:'0x'+'0'.repeat(64)})},{args:args({deadline:'1800000010'})},{args:args({deadline:'1900000000'})}]){
  const x=await fixture({asked:request(bad)});await assert.rejects(x.run(),undefined,JSON.stringify(bad));assert.equal(x.sent.length,0);assert.equal(await x.exists(),false);
 }
 for(const bad of [{amount:'10000000'},{network:'eip155:8453'},{asset:other},{extra:{nonce:'n'}}]){const x=await fixture({accepts:[offer(bad)]});await assert.rejects(x.run());assert.equal(x.sent.length,0);}
 const x=await fixture({chainId:8453n});await assert.rejects(x.run(),/Ethereum/);assert.equal(x.sent.length,0);
});

test('the amount must be one the bridge takes, within the limit; too little USDC or too dear gas stops before anything is sent',async()=>{
 const x=await fixture();await assert.rejects(x.run({usd:3}),/1, 5, 10/);await assert.rejects(x.run({usd:10}),/limit/);
 await assert.rejects((await fixture({usdc:4999999n})).run(),/USDC/);await assert.rejects((await fixture({eth:1n})).run(),/ETH/);
 const y=await fixture({gasPrice:10n**12n});await assert.rejects(y.run(),/gas/i);assert.equal(y.sent.length,0);assert.equal(x.prepared.length,0);
});

test('a broadcast or an answer that was lost: running it again reports the same deposit, never a second one',async()=>{
 const x=await fixture({answers:[{throws:TypeError('lost')}]});x.seen.lost=true;
 await assert.rejects(x.run(),/again/);assert.equal(await x.exists(),true);assert.equal((await fs.stat(x.journalPath)).mode&0o077,0);
 assert.equal((await x.run()).status,'complete');assert.equal(x.deposits().length,1);assert.equal(x.paid[0].payload.txHash,x.paid[1].payload.txHash);assert.equal(await x.exists(),false);
});

test('while Ethereum confirms it keeps asking; when it takes too long the deposit stays saved',async()=>{
 const pending={status:402,body:{error:{code:'payment_pending'}}};
 const x=await fixture({answers:[pending,pending]});assert.equal((await x.run()).status,'complete');assert.equal(x.paid.length,3);
 const y=await fixture({answers:Array(40).fill(pending)});await assert.rejects(y.run(),/again/);assert.equal(await y.exists(),true);assert.equal(y.deposits().length,1);
});

test('a deposit that reverted took nothing; the next run starts anew only once the revert is final',async()=>{
 const pending={status:402,body:{error:{code:'payment_pending'}}},x=await fixture({answers:[pending,pending]});x.seen.status=0;x.seen.block=100;
 await assert.rejects(x.run(),/not final/);assert.equal(await x.exists(),true);
 x.seen.block=90;await assert.rejects(x.run(),/failed on Ethereum/);assert.equal(await x.exists(),false);
 x.seen.status=1;assert.equal((await x.run()).status,'complete');assert.equal(x.deposits().length,2);
});

test('a deposit that is on Ethereum but refused is never paid again: PI may have credited it by itself',async()=>{
 const refused={status:402,body:{error:{code:'payment_rejected'}}},x=await fixture({answers:[{throws:TypeError('lost')},refused]});
 await assert.rejects(x.run());await assert.rejects(x.run(),/is on Ethereum.*status/);assert.equal(await x.exists(),true);assert.equal(x.deposits().length,1);
});

test('while the wallet has a transaction waiting, no other is sent',async()=>{
 const x=await fixture({allowance:0n});x.seen.mine=false;await assert.rejects(x.run(),/not mined/);await assert.rejects(x.run(),/waiting/);assert.equal(x.sent.length,1);assert.equal(x.deposits().length,0);
});

test('the default journal is the same file from any directory',async()=>{
 const {DEFAULT_JOURNAL}=await import('../private-inference-ethereum.mjs');assert.equal(DEFAULT_JOURNAL,path.resolve(import.meta.dirname,'../../wallets/pi-top-up-ethereum.json'));
});

test('a deposit never mined is given up only after its permit ran out at a final block and was not used',async()=>{
 const refused={status:402,body:{error:{code:'payment_rejected'}}},x=await fixture({answers:[refused,refused,refused]});x.seen.mine=false;
 await assert.rejects(x.run());x.later(4000);await assert.rejects(x.run(),/final/);assert.equal(x.deposits().length,1);
 x.seen.finalized=1800001801;x.seen.used=true;await assert.rejects(x.run());assert.equal(x.deposits().length,1);assert.equal(await x.exists(),true);
});

test('an expired, unused permit frees the next run to pay',async()=>{
 const x=await fixture({answers:[{throws:TypeError('lost')}],asked:request()});x.seen.mine=false;await assert.rejects(x.run());
 x.later(4000);x.seen.finalized=1800001801;await assert.rejects(x.run(),/never made.*again/i);assert.equal(await x.exists(),false);assert.equal(x.deposits().length,1);
});

test('a saved deposit belongs to its account, wallet and amount; a credited one counts as done; two runs do not both pay',async()=>{
 for(const other of [{apiKey:'pi_another_synthetic_key_000'},{privateKey:'0x'+'22'.repeat(32)},{usd:1}]){const x=await fixture({answers:[{throws:TypeError('lost')}]});await assert.rejects(x.run());await assert.rejects(x.run(other),/unfinished top-up/);assert.equal(x.paid.length,1);}
 const x=await fixture({answers:[{throws:TypeError('lost')},{status:409,body:{error:{code:'duplicate_payment'}}}]});await assert.rejects(x.run());assert.equal((await x.run()).status,'already-credited');assert.equal(await x.exists(),false);
 const y=await fixture();const both=await Promise.allSettled([y.run(),y.run()]);assert.equal(both.filter(r=>r.status==='fulfilled').length,1);assert.equal(y.deposits().length,1);
});

test('no key and no RPC address reaches an error',async()=>{
 const x=await fixture({answers:[{throws:TypeError('lost '+KEY)}]});const e=await x.run().catch(e=>e);assert.doesNotMatch(String(e.stack)+String(e.cause??''),/pi_synthetic|(11){32}|rpc\/secret/);
 const y=await fixture();const broken=await y.run({provider:{getNetwork:async()=>{throw Error('403 https://rpc/secret');},destroy(){}}}).catch(e=>e);assert.match(broken.message,/ETHEREUM_RPC_URL/);assert.doesNotMatch(String(broken.stack)+String(broken.cause??''),/secret/);
});
