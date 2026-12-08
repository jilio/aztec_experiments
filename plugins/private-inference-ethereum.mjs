import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {Interface,JsonRpcProvider,MaxUint256,Transaction,parseEther} from 'ethers';
import {PI_ORIGIN} from './private-inference.mjs';
import {topUpWallet} from './private-inference-topup.mjs';

/** The one place this command sends money: Inference Money's bridge on Ethereum.
 * https://github.com/Galactica-corp/inference-money (mainnet manifest). Pinned here,
 * so an answer from the server cannot point the wallet anywhere else. */
export const ETHEREUM=Object.freeze({chainId:1,usdc:'0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',permit2:'0x000000000022D473030F116dDEE9F6B43aC78BA3',router:'0x51948A244aB4f1ad658756c41449A8B98CA8ce16'});
/** One place whatever directory the command runs from: a second journal could pay a second time. */
export const DEFAULT_JOURNAL=fileURLToPath(new URL('../wallets/pi-top-up-ethereum.json',import.meta.url));
export const AMOUNTS=[1,5,10,50,100,500,1000,5000];
export const DEPOSIT_TYPES={PermitWitnessTransferFrom:[{name:'permitted',type:'TokenPermissions'},{name:'spender',type:'address'},{name:'nonce',type:'uint256'},{name:'deadline',type:'uint256'},{name:'witness',type:'DepositWitness'}],
 TokenPermissions:[{name:'token',type:'address'},{name:'amount',type:'uint256'}],DepositWitness:[{name:'aztecRecipient',type:'bytes32'},{name:'secretHash',type:'bytes32'},{name:'isPrivate',type:'bool'}]};
export const ROUTER_ABI=new Interface(['function deposit(uint256 amount,bytes32 aztecRecipient,bytes32 secretHash,bool isPrivate,uint256 nonce,uint256 deadline,bytes signature) returns(bytes32,uint256)']);
export const TOKEN_ABI=new Interface(['function balanceOf(address) view returns(uint256)','function allowance(address,address) view returns(uint256)','function approve(address,uint256) returns(bool)','function nonceBitmap(address,uint256) view returns(uint256)']);

const ZERO='0x'+'0'.repeat(64),header=v=>Buffer.from(JSON.stringify(v)).toString('base64'),same=(a,b)=>String(a).toLowerCase()===String(b).toLowerCase();
const quoteOf=response=>{try{const q=JSON.parse(Buffer.from(response.headers.get('payment-required')??'','base64').toString('utf8'));return response.status===402&&q?.x402Version===2&&Array.isArray(q.accepts)?q:null;}catch{return null;}};

/** Buys Private Inference credit with USDC on Ethereum in one transaction: a deposit
 * into Inference Money's bridge to Aztec that only Private Inference can claim. The
 * wallet pays the gas and needs no Aztec account. The signed transaction is saved
 * before it is sent, and its Permit2 permit works once: running the command again
 * sends and reports the same deposit. */
export async function topUpFromEthereum({apiKey,privateKey,usd,maxUsd,maxGasEth='0.01',journalPath=DEFAULT_JOURNAL,rpcUrl='https://ethereum-rpc.publicnode.com',provider,fetchImpl=fetch,
 now=()=>Math.floor(Date.now()/1000),sleep=ms=>new Promise(r=>setTimeout(r,ms)),waitS=900,onStatus=()=>{}}){
 if(typeof apiKey!=='string'||!/^pi_[A-Za-z0-9_-]{16,256}$/.test(apiKey))throw Error('Configure PI_API_KEY locally');
 const wallet=topUpWallet(privateKey),from=wallet.address;
 if(!AMOUNTS.includes(usd))throw Error('The bridge takes only round amounts: '+AMOUNTS.join(', ')+' USD');
 if(!Number.isFinite(maxUsd)||usd>maxUsd)throw Error('Top-up is above the configured limit');
 const maxGas=parseEther(String(maxGasEth)),amount=String(usd*1e6),account=createHash('sha256').update(apiKey).digest('hex').slice(0,16),lockPath=journalPath+'.lock';
 await fs.mkdir(path.dirname(path.resolve(journalPath)),{recursive:true,mode:0o700});let lock;
 try{lock=await fs.open(lockPath,'wx',0o600);}catch{throw Error('Another top-up is running or stopped abruptly. If none is running, check the balance with status before removing '+lockPath);}
 provider??=new JsonRpcProvider(rpcUrl);
 // An RPC error may quote its URL, which may hold a key: only this fixed text leaves.
 const chain=async read=>{try{return await read();}catch{throw Error('Cannot read Ethereum; check ETHEREUM_RPC_URL and run the same command again');}};
 const read=async(to,name,params,blockTag)=>TOKEN_ABI.decodeFunctionResult(name,await chain(()=>provider.call({to,data:TOKEN_ABI.encodeFunctionData(name,params),...(blockTag===undefined?{}:{blockTag})})))[0];
 const post=async(extra={})=>{
  try{return await fetchImpl(PI_ORIGIN+'/v1/session/fund?usd='+usd,{method:'POST',redirect:'error',signal:AbortSignal.timeout(120000),headers:{authorization:'Bearer '+apiKey,...extra}});}
  catch{throw Error(extra['payment-signature']?'No answer from Private Inference. Run the same command again: it reports the same deposit, not a second one':'Private Inference is unreachable; nothing was paid');}
 };
 const sign=async(to,data)=>{
  const [fee,nonce,mined]=await chain(()=>Promise.all([provider.getFeeData(),provider.getTransactionCount(from,'pending'),provider.getTransactionCount(from,'latest')]));
  if(nonce!==mined)throw Error('The wallet has a transaction waiting to be mined. Run the same command again when it is; no USDC was paid');
  let gas;try{gas=await provider.estimateGas({from,to,data});}catch{throw Error('Ethereum would refuse the transaction, or cannot be read; nothing was sent');}
  const gasLimit=gas*5n/4n,maxFeePerGas=fee.maxFeePerGas,cost=gasLimit*(maxFeePerGas??0n);
  if(!maxFeePerGas||cost>maxGas)throw Error('The gas could cost more than PI_MAX_GAS_ETH; nothing was sent');
  if(await chain(()=>provider.getBalance(from))<cost)throw Error('The wallet has too little ETH for gas; nothing was sent');
  return wallet.signTransaction({type:2,chainId:ETHEREUM.chainId,to,data,value:0n,nonce,gasLimit,maxFeePerGas,maxPriorityFeePerGas:fee.maxPriorityFeePerGas??0n});
 };
 const receipt=hash=>chain(()=>provider.getTransactionReceipt(hash));
 const drop=()=>fs.unlink(journalPath);

 try{
  if((await chain(()=>provider.getNetwork())).chainId!==BigInt(ETHEREUM.chainId))throw Error('ETHEREUM_RPC_URL is not Ethereum mainnet');
  let saved;
  try{saved=JSON.parse(await fs.readFile(journalPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw Error('Unreadable top-up journal '+journalPath);}
  if(saved&&(saved.account!==account||saved.from!==from||saved.usd!==usd))throw Error('An unfinished top-up of $'+saved.usd+' from '+saved.from+' is saved in '+journalPath+': finish it first with the same key, wallet and amount');
  // Given up only when no block can hold it any more: the permit ran out at a final
  // block, and was not used there by any transaction.
  if(saved&&now()>Number(saved.deadline)+120&&!await receipt(saved.hash)){
   const block=await chain(()=>provider.getBlock('finalized'));
   if(block.timestamp<=Number(saved.deadline))throw Error('The earlier deposit is not mined, but Ethereum is not final past its expiry yet. Try again in half an hour');
   const nonce=BigInt(saved.permitNonce);
   if((await read(ETHEREUM.permit2,'nonceBitmap',[from,nonce>>8n],block.number)>>(nonce&255n))&1n)throw Error('The earlier deposit was made in another transaction. Check the balance with status before removing '+journalPath);
   await drop();throw Error('The earlier deposit was never made and can no longer be. Run the same command again to pay');
  }

  if(!saved){
   if(await read(ETHEREUM.usdc,'balanceOf',[from])<BigInt(amount))throw Error('The wallet has less USDC on Ethereum than the top-up');
   const quote=quoteOf(await post()),offer=quote?.accepts.find(a=>a?.scheme==='exact'&&a.network==='eip155:'+ETHEREUM.chainId&&same(a.asset,ETHEREUM.usdc)&&a.extra?.deposit==='split');
   if(!offer||offer.amount!==amount||typeof offer.extra.nonce!=='string')throw Error('Private Inference offers no such payment from Ethereum now');
   const prepared=quoteOf(await post({'x-402-prepare':header({nonce:offer.extra.nonce,senderAddress:from})})),accepted=prepared?.accepts[0],r=accepted?.extra?.request,a=r?.args;
   if(!a)throw Error('Private Inference could not prepare the deposit; nothing was paid');
   const hash32=/^0x[0-9a-fA-F]{64}$/,uint=/^(0|[1-9][0-9]{0,77})$/,left=Number(a.deadline)-now();
   if(r.chainId!==ETHEREUM.chainId||!['usdc','permit2','router'].every(k=>same(r[k],ETHEREUM[k]))||r.amount!==amount||a.amount!==amount||a.isPrivate!==true||a.aztecRecipient!==ZERO||
    !hash32.test(a.secretHash??'')||a.secretHash===ZERO||!uint.test(a.nonce??'')||!uint.test(a.deadline??'')||!(left>=300&&left<=3600))throw Error('The prepared deposit is not the expected one; nothing was paid');
   if(await read(ETHEREUM.usdc,'allowance',[from,ETHEREUM.permit2])<BigInt(amount)){
    onStatus('Allowing Permit2 to move this wallet\'s USDC (once per wallet)');
    const raw=await sign(ETHEREUM.usdc,TOKEN_ABI.encodeFunctionData('approve',[ETHEREUM.permit2,MaxUint256])),hash=Transaction.from(raw).hash,until=now()+waitS;
    try{await provider.broadcastTransaction(raw);}catch{/* The receipt below decides. */}
    for(let mined;!(mined=await receipt(hash));await sleep(5000))if(now()>until)throw Error('The Permit2 approval '+hash+' is not mined yet; no USDC was paid. Run the same command again later');
    if((await receipt(hash))?.status!==1)throw Error('The Permit2 approval failed; no USDC was paid');
   }
   // Built from the checked fields: the server's own typed data is never signed.
   const signature=await wallet.signTypedData({name:'Permit2',chainId:ETHEREUM.chainId,verifyingContract:ETHEREUM.permit2},DEPOSIT_TYPES,
    {permitted:{token:ETHEREUM.usdc,amount},spender:ETHEREUM.router,nonce:a.nonce,deadline:a.deadline,witness:{aztecRecipient:a.aztecRecipient,secretHash:a.secretHash,isPrivate:true}});
   const raw=await sign(ETHEREUM.router,ROUTER_ABI.encodeFunctionData('deposit',[amount,a.aztecRecipient,a.secretHash,true,a.nonce,a.deadline,signature])),hash=Transaction.from(raw).hash;
   saved={account,from,usd,hash,raw,deadline:a.deadline,permitNonce:a.nonce,payment:header({x402Version:2,resource:prepared.resource,accepted,payload:{txHash:hash}})};
   const file=await fs.open(journalPath,'wx',0o600);try{await file.writeFile(JSON.stringify(saved));await file.sync();}finally{await file.close();}
  }

  if(!await receipt(saved.hash)){onStatus('Sending the deposit '+saved.hash);try{await provider.broadcastTransaction(saved.raw);}catch{/* Known already, or lost: the same bytes are sent again next time. */}}
  onStatus('Waiting for Ethereum to confirm the deposit');
  for(const until=now()+waitS;;await sleep(5000)){
   const response=await post({'payment-signature':saved.payment}),body=await response.json().catch(()=>null),code=/^[a-z_]{1,40}$/.test(body?.error?.code??'')?body.error.code:'no code';
   if(response.status===409&&code==='duplicate_payment'){await drop();return {status:'already-credited',amountUsd:usd,transaction:saved.hash};}
   if(response.ok){
    if(!Number.isSafeInteger(body?.available))throw Error('Private Inference returned no confirmed balance; run the same command again');
    await drop();return {status:'complete',amountUsd:usd,balanceUsd:body.available/1e6,transaction:saved.hash};
   }
   const mined=await receipt(saved.hash);
   if(mined?.status===0){
    // A reorganisation could still make it succeed beside a second deposit.
    if(mined.blockNumber>(await chain(()=>provider.getBlock('finalized'))).number)throw Error('The deposit '+saved.hash+' failed, but that is not final yet. Run the same command again in half an hour');
    await drop();throw Error('The deposit '+saved.hash+' failed on Ethereum: only gas was spent. Run the same command again to pay');
   }
   // PI credits a deposit it was told of by itself, and then no longer knows the request.
   if(code!=='payment_pending'&&mined)throw Error('The deposit '+saved.hash+' is on Ethereum, but Private Inference answered HTTP '+response.status+', '+code+'. It may be credited already: check the balance with status. If it is, remove '+journalPath+'; if not, run the same command again or ask Private Inference with this transaction');
   if(code!=='payment_pending')throw Error('Private Inference did not confirm the deposit '+saved.hash+' (HTTP '+response.status+', '+code+'). Run the same command again: it reports the same deposit');
   if(now()>until)throw Error('Ethereum has not confirmed the deposit '+saved.hash+' yet. Run the same command again: it reports the same deposit');
  }
 }finally{provider.destroy?.();await lock.close();await fs.unlink(lockPath);}
}
