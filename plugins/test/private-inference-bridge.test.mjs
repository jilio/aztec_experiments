// Bridging USDC from Ethereum to the operator's Aztec account as Inference Money, against stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Transaction,Wallet,verifyTypedData} from 'ethers';
import {encodeAbiParameters,encodeEventTopics} from 'viem';
import {AztecAddress} from '@aztec-labs/aztec.js/addresses';
import {MAINNET_MANIFEST,PERMIT2_DEPOSIT_ROUTER_ABI,decodeClaimTicket} from '@galactica-net/inference-money-core';
import {bridgeToAztec,bridgeOn} from '../private-inference-bridge.mjs';
import {DEPOSIT_TYPES,ETHEREUM,ROUTER_ABI,TOKEN_ABI} from '../private-inference-ethereum.mjs';

const PRIVATE='0x'+'11'.repeat(32),wallet=new Wallet(PRIVATE),ZERO='0x'+'0'.repeat(64),KEY='0x'+'4b'.repeat(32);
const OPERATOR=(await AztecAddress.random()).toString();

// The router's Deposit event for a sent deposit, as Ethereum would log it.
function depositLog(t){
 const [amount,aztecRecipient,secretHash,isPrivate]=ROUTER_ABI.parseTransaction({data:t.data}).args;
 const event=PERMIT2_DEPOSIT_ROUTER_ABI.find(e=>e.type==='event'&&e.name==='Deposit');
 return {address:ETHEREUM.router,blockNumber:90,transactionHash:t.hash,index:0,
  topics:encodeEventTopics({abi:[event],eventName:'Deposit',args:{depositor:wallet.address,aztecRecipient}}),
  data:encodeAbiParameters(event.inputs.filter(i=>!i.indexed),[KEY,42n,amount,secretHash,isPrivate])};
}

async function fixture({allowance=10n**30n,usdc=10n**9n,eth=10n**18n,gasPrice=10n**9n,chainId=1n}={}){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pi-bridge-')),journalPath=path.join(dir,'bridge.json'),ticketsPath=path.join(dir,'pi-vault.bridges.jsonl');
 const sent=[],seen={lost:false,status:1,mine:true,used:false,finalized:1800000000};let clock=1800000000,nonce=7;
 const provider={
  getNetwork:async()=>({chainId}),getBalance:async()=>eth,getTransactionCount:async(_,tag)=>tag==='latest'&&!seen.mine?7:nonce,getFeeData:async()=>({maxFeePerGas:gasPrice,maxPriorityFeePerGas:1n}),estimateGas:async()=>100000n,
  call:async tx=>{const name=TOKEN_ABI.parseTransaction({data:tx.data})?.name;
   if(name==='balanceOf')return TOKEN_ABI.encodeFunctionResult(name,[usdc]);if(name==='allowance')return TOKEN_ABI.encodeFunctionResult(name,[allowance]);
   return TOKEN_ABI.encodeFunctionResult('nonceBitmap',[seen.used?1n<<3n:0n]);},
  broadcastTransaction:async raw=>{const t=Transaction.from(raw);if(sent.some(s=>s.hash===t.hash))throw Error('already known');sent.push(t);nonce=Math.max(nonce,t.nonce+1);if(t.to===ETHEREUM.usdc)allowance=10n**30n;if(seen.lost)throw Error('lost https://rpc/secret');return {hash:t.hash};},
  getTransactionReceipt:async hash=>{const t=sent.find(s=>s.hash===hash);if(!seen.mine||!t)return null;return {status:seen.status,blockNumber:seen.block??90,logs:t.to===ETHEREUM.router?[depositLog(t)]:[]};},
  getBlock:async tag=>tag==='finalized'?{number:99,hash:'0x'+'99'.repeat(32),timestamp:seen.finalized}:{number:100,hash:'0x'+'aa'.repeat(32),timestamp:clock},destroy(){},
 };
 const run=(options={})=>bridgeToAztec({privateKey:PRIVATE,operator:OPERATOR,usd:5,maxUsd:5,ticketsPath,journalPath,provider,now:()=>clock,sleep:async()=>{clock+=5;},waitS:60,...options});
 const deposits=()=>sent.filter(t=>t.to===ETHEREUM.router);
 const tickets=async()=>(await fs.readFile(ticketsPath,'utf8').catch(()=>'')).split('\n').filter(Boolean).map(l=>decodeClaimTicket(JSON.parse(l).ticket));
 return {run,sent,seen,deposits,tickets,journalPath,ticketsPath,later:s=>{clock+=s;},exists:()=>fs.access(journalPath).then(()=>true,()=>false)};
}

test('one private deposit to the operator; its claim ticket is handed to pi-vault',async()=>{
 const x=await fixture();const r=await x.run();
 assert.deepEqual(r,{status:'deposited',amountUsd:5,transaction:x.sent[0].hash,operator:OPERATOR,claimBy:'pi-vault keep'});
 const d=ROUTER_ABI.parseTransaction({data:x.sent[0].data}).args;
 // Private: Ethereum never sees the Aztec account.
 assert.equal(d[0],5000000n);assert.equal(d[1],ZERO);assert.equal(d[3],true);assert.notEqual(d[2],ZERO);
 assert.equal(verifyTypedData({name:'Permit2',chainId:1,verifyingContract:ETHEREUM.permit2},DEPOSIT_TYPES,{permitted:{token:ETHEREUM.usdc,amount:'5000000'},spender:ETHEREUM.router,nonce:d[4],deadline:d[5],
  witness:{aztecRecipient:ZERO,secretHash:d[2],isPrivate:true}},d[6]),wallet.address);
 const [t,...more]=await x.tickets();assert.equal(more.length,0);
 assert.equal(t.messageHash,KEY);assert.equal(t.leafIndex,42n);assert.equal(t.depositor.toLowerCase(),wallet.address.toLowerCase());
 assert.equal(t.draft.intent.recipient.toString(),OPERATOR);assert.equal(t.draft.intent.kind,'private');assert.equal(t.draft.secretHash.toString(),d[2]);
 assert.equal((await fs.stat(x.ticketsPath)).mode&0o077,0);assert.equal(await x.exists(),false);
});

test('the bridge contracts are the pinned ones; another network is refused',()=>{
 assert.equal(bridgeOn('mainnet'),MAINNET_MANIFEST);assert.equal(bridgeOn('testnet').l1.chainId,11155111);assert.throws(()=>bridgeOn('base'),/mainnet or testnet/);
});

test('nothing is sent for a bad operator, amount, limit, chain, too little USDC or too dear gas',async()=>{
 const x=await fixture();
 await assert.rejects(x.run({operator:'0x1234'}),/PI_VAULT_OPERATOR/);await assert.rejects(x.run({ticketsPath:''}),/PI_VAULT_BRIDGES/);
 await assert.rejects(x.run({usd:3}),/1, 5, 10/);await assert.rejects(x.run({usd:10}),/limit/);
 await assert.rejects((await fixture({chainId:8453n})).run(),/chain/);await assert.rejects((await fixture({usdc:4999999n})).run(),/USDC/);
 const y=await fixture({gasPrice:10n**12n});await assert.rejects(y.run(),/gas/i);assert.equal(y.sent.length,0);assert.equal(x.sent.length,0);
});

test('a wallet that has not used Permit2 allows it first, once',async()=>{
 const x=await fixture({allowance:0n});await x.run();assert.deepEqual(x.sent.map(t=>t.to),[ETHEREUM.usdc,ETHEREUM.router]);
 await x.run();assert.equal(x.sent.filter(t=>t.to===ETHEREUM.usdc).length,1);assert.equal(x.deposits().length,2);
});

test('a lost broadcast: running it again sends the same deposit, and the ticket is handed over once',async()=>{
 const x=await fixture();x.seen.lost=true;x.seen.mine=false;
 await assert.rejects(x.run(),/not mined yet.*again/);assert.equal(await x.exists(),true);assert.equal((await fs.stat(x.journalPath)).mode&0o077,0);
 x.seen.lost=false;x.seen.mine=true;assert.equal((await x.run()).status,'deposited');assert.equal(x.deposits().length,1);assert.equal((await x.tickets()).length,1);
});

test('a deposit that reverted took nothing; the next run starts anew only once the revert is final',async()=>{
 const x=await fixture();x.seen.status=0;x.seen.block=100;
 await assert.rejects(x.run(),/not final/);assert.equal(await x.exists(),true);
 x.seen.block=90;await assert.rejects(x.run(),/failed on Ethereum/);assert.equal(await x.exists(),false);assert.equal((await x.tickets()).length,0);
 x.seen.status=1;assert.equal((await x.run()).status,'deposited');assert.equal(x.deposits().length,2);
});

test('a saved deposit belongs to its wallet, operator and amount; two runs do not both pay',async()=>{
 for(const other of [{privateKey:'0x'+'22'.repeat(32)},{usd:1},{operator:(await AztecAddress.random()).toString()}]){
  const x=await fixture();x.seen.mine=false;await assert.rejects(x.run());await assert.rejects(x.run(other),/unfinished deposit/);assert.equal(x.deposits().length,1);
 }
 const y=await fixture();const both=await Promise.allSettled([y.run(),y.run()]);assert.equal(both.filter(r=>r.status==='fulfilled').length,1);assert.equal(y.deposits().length,1);
});

test('no key and no RPC address reaches an error',async()=>{
 const x=await fixture();const broken=await x.run({provider:{getNetwork:async()=>{throw Error('403 https://rpc/secret');},destroy(){}}}).catch(e=>e);
 assert.match(broken.message,/ETHEREUM_RPC_URL/);assert.doesNotMatch(String(broken.stack)+String(broken.cause??''),/secret|(11){32}/);
});
