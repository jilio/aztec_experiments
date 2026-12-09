import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {JsonRpcProvider,MaxUint256,Transaction,parseEther} from 'ethers';
import {AztecAddress} from '@aztec-labs/aztec.js/addresses';
import {MAINNET_MANIFEST,TESTNET_MANIFEST,prepareDeposit,encodeTicket,decodeDepositDraft,ticketFromReceiptLogs} from '@galactica-net/inference-money-core';
import {ETHEREUM,AMOUNTS,DEPOSIT_TYPES,ROUTER_ABI,TOKEN_ABI} from './private-inference-ethereum.mjs';
import {topUpWallet} from './private-inference-topup.mjs';

/** Bridges USDC from Ethereum to the operator's own Aztec account as Inference Money, for its
 * private sessions with Private Inference (PRIVATE_INFERENCE.md). The deposit is private: the
 * Ethereum transaction does not name the Aztec account. Only that account can claim it, which
 * `pi-vault keep` does from the claim ticket this command appends to PI_VAULT_BRIDGES. */
export const DEFAULT_JOURNAL=fileURLToPath(new URL('../wallets/pi-bridge-aztec.json',import.meta.url));

// Pinned in private-inference-ethereum.mjs as well: the SDK's mainnet manifest must name the same contracts.
const NETWORKS={mainnet:MAINNET_MANIFEST,testnet:TESTNET_MANIFEST};
const ZERO='0x'+'0'.repeat(64),same=(a,b)=>String(a).toLowerCase()===String(b).toLowerCase();
const AZTEC_ADDRESS=/^0x[0-9a-fA-F]{64}$/;

/** The bridge's contracts on Ethereum for `network`, checked against the pinned mainnet ones. */
export function bridgeOn(network='mainnet'){
 const m=NETWORKS[network];if(!m)throw Error('PI_BRIDGE_NETWORK is mainnet or testnet');
 if(network==='mainnet'&&!['usdc','permit2','router'].every(k=>same(m.l1[k],ETHEREUM[k]))||network==='mainnet'&&m.l1.chainId!==ETHEREUM.chainId)throw Error('The Inference Money package names other bridge contracts than the pinned ones; nothing was sent');
 return m;
}

/** One private deposit of `usd` (a round amount the bridge takes) from the Ethereum wallet to the
 * operator's Aztec address. The draft (it holds the claim's secret) and the signed transaction are
 * saved before anything is sent; after any failure run the same command again, and it sends and
 * reports the same deposit. Once mined, the claim ticket is appended to `ticketsPath` and the
 * journal removed. */
export async function bridgeToAztec({privateKey,operator,usd,maxUsd,ticketsPath,network='mainnet',maxGasEth='0.01',journalPath=DEFAULT_JOURNAL,rpcUrl,provider,
 now=()=>Math.floor(Date.now()/1000),sleep=ms=>new Promise(r=>setTimeout(r,ms)),waitS=900,onStatus=()=>{}}){
 const m=bridgeOn(network),wallet=topUpWallet(privateKey),from=wallet.address;
 if(typeof operator!=='string'||!AZTEC_ADDRESS.test(operator))throw Error('Configure PI_VAULT_OPERATOR, the operator\'s Aztec address (pi-vault address)');
 if(typeof ticketsPath!=='string'||!ticketsPath)throw Error('Configure PI_VAULT_BRIDGES, the file pi-vault claims from');
 if(!AMOUNTS.includes(usd))throw Error('The bridge takes only round amounts: '+AMOUNTS.join(', ')+' USD');
 if(!Number.isFinite(maxUsd)||usd>maxUsd)throw Error('The deposit is above the configured limit');
 const maxGas=parseEther(String(maxGasEth)),amount=String(usd*1e6),lockPath=journalPath+'.lock';
 await fs.mkdir(path.dirname(path.resolve(journalPath)),{recursive:true,mode:0o700});let lock;
 try{lock=await fs.open(lockPath,'wx',0o600);}catch{throw Error('Another bridge deposit is running or stopped abruptly. If none is running, check '+journalPath+' before removing '+lockPath);}
 provider??=new JsonRpcProvider(rpcUrl??(network==='mainnet'?'https://ethereum-rpc.publicnode.com':'https://ethereum-sepolia-rpc.publicnode.com'));
 // An RPC error may quote its URL, which may hold a key: only this fixed text leaves.
 const chain=async read=>{try{return await read();}catch{throw Error('Cannot read Ethereum; check ETHEREUM_RPC_URL and run the same command again');}};
 const read=async(to,name,params,blockTag)=>TOKEN_ABI.decodeFunctionResult(name,await chain(()=>provider.call({to,data:TOKEN_ABI.encodeFunctionData(name,params),...(blockTag===undefined?{}:{blockTag})})))[0];
 const sign=async(to,data)=>{
  const [fee,nonce,mined]=await chain(()=>Promise.all([provider.getFeeData(),provider.getTransactionCount(from,'pending'),provider.getTransactionCount(from,'latest')]));
  if(nonce!==mined)throw Error('The wallet has a transaction waiting to be mined. Run the same command again when it is; no USDC was sent');
  let gas;try{gas=await provider.estimateGas({from,to,data});}catch{throw Error('Ethereum would refuse the transaction, or cannot be read; nothing was sent');}
  const gasLimit=gas*5n/4n,maxFeePerGas=fee.maxFeePerGas,cost=gasLimit*(maxFeePerGas??0n);
  if(!maxFeePerGas||cost>maxGas)throw Error('The gas could cost more than PI_MAX_GAS_ETH; nothing was sent');
  if(await chain(()=>provider.getBalance(from))<cost)throw Error('The wallet has too little ETH for gas; nothing was sent');
  return wallet.signTransaction({type:2,chainId:m.l1.chainId,to,data,value:0n,nonce,gasLimit,maxFeePerGas,maxPriorityFeePerGas:fee.maxPriorityFeePerGas??0n});
 };
 const receipt=hash=>chain(()=>provider.getTransactionReceipt(hash));
 const drop=()=>fs.unlink(journalPath);

 try{
  if((await chain(()=>provider.getNetwork())).chainId!==BigInt(m.l1.chainId))throw Error('ETHEREUM_RPC_URL is not the bridge\'s chain ('+network+')');
  let saved;
  try{saved=JSON.parse(await fs.readFile(journalPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw Error('Unreadable bridge journal '+journalPath);}
  if(saved&&(saved.from!==from||saved.usd!==usd||!same(saved.operator,operator)||saved.network!==network))throw Error('An unfinished deposit of $'+saved.usd+' from '+saved.from+' is saved in '+journalPath+': finish it first with the same wallet, operator and amount');
  // Given up only when no block can hold it any more: the permit ran out at a final block and was not used.
  if(saved&&now()>Number(saved.deadline)+120&&!await receipt(saved.hash)){
   const block=await chain(()=>provider.getBlock('finalized'));
   if(block.timestamp<=Number(saved.deadline))throw Error('The earlier deposit is not mined, but Ethereum is not final past its expiry yet. Try again in half an hour');
   const nonce=BigInt(saved.permitNonce);
   if((await read(m.l1.permit2,'nonceBitmap',[from,nonce>>8n],block.number)>>(nonce&255n))&1n)throw Error('The earlier deposit was made in another transaction. Find it on Ethereum before removing '+journalPath);
   await drop();throw Error('The earlier deposit was never made and can no longer be. Run the same command again to send it');
  }

  if(!saved){
   if(await read(m.l1.usdc,'balanceOf',[from])<BigInt(amount))throw Error('The wallet has less USDC on Ethereum than the deposit');
   const [latest,final]=await Promise.all([chain(()=>provider.getBlock('latest')),chain(()=>provider.getBlock('finalized'))]);
   const d=await prepareDeposit({amount:BigInt(amount),recipient:AztecAddress.fromStringUnsafe(operator),kind:'private'},m,()=>BigInt(latest.timestamp));
   // Who sends it, and the final block before the signature: the SDK checks the mined event against both.
   d.submission={account:from,chainId:m.l1.chainId,fromBlock:BigInt(final.number),fromBlockHash:final.hash};
   const {message}=d.typedData,w=d.witness;
   // A private deposit names no Aztec account on Ethereum: its secret hash binds the recipient.
   if(w.aztecRecipient!==ZERO||w.isPrivate!==true||String(message.permitted.amount)!==amount||!same(message.spender,m.l1.router)||!same(message.permitted.token,m.l1.usdc))throw Error('The prepared deposit is not the expected one; nothing was sent');
   if(await read(m.l1.usdc,'allowance',[from,m.l1.permit2])<BigInt(amount)){
    onStatus('Allowing Permit2 to move this wallet\'s USDC (once per wallet)');
    const raw=await sign(m.l1.usdc,TOKEN_ABI.encodeFunctionData('approve',[m.l1.permit2,MaxUint256])),hash=Transaction.from(raw).hash,until=now()+waitS;
    try{await provider.broadcastTransaction(raw);}catch{/* The receipt below decides. */}
    for(let mined;!(mined=await receipt(hash));await sleep(5000))if(now()>until)throw Error('The Permit2 approval '+hash+' is not mined yet; no USDC was sent. Run the same command again later');
    if((await receipt(hash))?.status!==1)throw Error('The Permit2 approval failed; no USDC was sent');
   }
   const nonce=String(message.nonce),deadline=String(message.deadline);
   const signature=await wallet.signTypedData({name:'Permit2',chainId:m.l1.chainId,verifyingContract:m.l1.permit2},DEPOSIT_TYPES,
    {permitted:{token:m.l1.usdc,amount},spender:m.l1.router,nonce,deadline,witness:{aztecRecipient:ZERO,secretHash:w.secretHash,isPrivate:true}});
   const raw=await sign(m.l1.router,ROUTER_ABI.encodeFunctionData('deposit',[amount,ZERO,w.secretHash,true,nonce,deadline,signature])),hash=Transaction.from(raw).hash;
   saved={from,usd,operator,network,hash,raw,deadline,permitNonce:nonce,draft:encodeTicket('draft',{...d,l1TxHash:hash})};
   const file=await fs.open(journalPath,'wx',0o600);try{await file.writeFile(JSON.stringify(saved));await file.sync();}finally{await file.close();}
  }

  if(!await receipt(saved.hash)){onStatus('Sending the deposit '+saved.hash);try{await provider.broadcastTransaction(saved.raw);}catch{/* Known already, or lost: the same bytes are sent again next time. */}}
  onStatus('Waiting for Ethereum to mine the deposit');
  let mined;
  for(const until=now()+waitS;!(mined=await receipt(saved.hash));await sleep(5000))if(now()>until)throw Error('The deposit '+saved.hash+' is not mined yet. Run the same command again: it reports the same deposit');
  if(mined.status!==1){
   // A reorganisation could still make it succeed beside a second deposit.
   if(mined.blockNumber>(await chain(()=>provider.getBlock('finalized'))).number)throw Error('The deposit '+saved.hash+' failed, but that is not final yet. Run the same command again in half an hour');
   await drop();throw Error('The deposit '+saved.hash+' failed on Ethereum: only gas was spent. Run the same command again to send it');
  }
  const draft=decodeDepositDraft(saved.draft);
  const ticket=ticketFromReceiptLogs(draft,mined.logs.map(l=>({address:l.address,topics:[...l.topics],data:l.data,blockNumber:BigInt(l.blockNumber),transactionHash:l.transactionHash,logIndex:l.index})),m);
  // Appended once: a run that stopped after this line and before the journal went finds it here.
  const line=JSON.stringify({ticket:encodeTicket('claim',ticket)})+'\n';
  let have='';try{have=await fs.readFile(ticketsPath,'utf8');}catch(error){if(error.code!=='ENOENT')throw Error('Unreadable '+ticketsPath);}
  if(!have.includes(ticket.messageHash)){
   const file=await fs.open(ticketsPath,'a',0o600);try{await file.appendFile(line);await file.sync();}finally{await file.close();}
  }
  await drop();
  return {status:'deposited',amountUsd:usd,transaction:saved.hash,operator,claimBy:'pi-vault keep'};
 }finally{provider.destroy?.();await lock.close();await fs.unlink(lockPath);}
}

