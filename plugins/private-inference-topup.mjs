import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Wallet,JsonRpcProvider,Interface,getAddress,isAddress,hexlify,randomBytes} from 'ethers';
import {PI_ORIGIN} from './private-inference.mjs';

const USDC='0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',CHAIN=8453;
export const TOP_UP_TYPES={TransferWithAuthorization:[{name:'from',type:'address'},{name:'to',type:'address'},{name:'value',type:'uint256'},
 {name:'validAfter',type:'uint256'},{name:'validBefore',type:'uint256'},{name:'nonce',type:'bytes32'}]};
const decode=text=>{try{return JSON.parse(Buffer.from(text??'','base64').toString('utf8'));}catch{return null;}};

/** The operator's Base wallet. The key stays here: ethers puts a bad key in its error. */
export function topUpWallet(privateKey){
 const key=String(privateKey??'').trim().replace(/^0x/,'');
 if(!/^[a-fA-F0-9]{64}$/.test(key))throw Error('Configure PI_WALLET_PRIVATE_KEY (32-byte hex) locally');
 return new Wallet('0x'+key);
}

/** Whether Base has taken (or cancelled) this exact authorization. Read at a final
 * block past its expiry: a node that lags, or a reorg, cannot make a taken payment
 * look free. The RPC URL may hold a key, so its errors never leave. */
export async function authorizationUsedOnBase({from,nonce,validBefore},url='https://mainnet.base.org',provider=new JsonRpcProvider(url)){
 let block,used;
 try{
  if(Number((await provider.getNetwork()).chainId)!==CHAIN)throw Error();
  block=await provider.getBlock('finalized');
  if(block.timestamp>Number(validBefore)){
   const abi=new Interface(['function authorizationState(address,bytes32) view returns(bool)']);
   used=abi.decodeFunctionResult('authorizationState',await provider.call({to:USDC,data:abi.encodeFunctionData('authorizationState',[from,nonce]),blockTag:block.number}))[0];
  }
 }catch{throw Error('Cannot read Base; check BASE_RPC_URL');}finally{provider.destroy();}
 if(used===undefined)throw Error('The earlier payment expired, but Base is not final past it yet. Try again in half an hour');
 return used;
}

/** Buys Private Inference credit with USDC on Base (x402, EIP-3009; PI pays the gas).
 * The signed payment is saved before it is sent. Running the command again sends
 * the same payment, whose nonce Base accepts once, until PI confirms it or it has
 * expired without being taken. */
export async function topUpPrivateInference({apiKey,privateKey,usd,maxUsd,journalPath,fetchImpl=fetch,now=()=>Math.floor(Date.now()/1000),authorizationUsed=authorizationUsedOnBase}){
 if(typeof apiKey!=='string'||!/^pi_[A-Za-z0-9_-]{16,256}$/.test(apiKey))throw Error('Configure PI_API_KEY locally');
 const wallet=topUpWallet(privateKey);
 if(!Number.isFinite(usd)||usd<=0||!Number.isFinite(maxUsd)||maxUsd<=0)throw Error('A positive top-up amount and limit are required');
 if(usd>maxUsd)throw Error('Top-up is above the configured limit');
 await fs.mkdir(path.dirname(path.resolve(journalPath)),{recursive:true,mode:0o700});
 const account=createHash('sha256').update(apiKey).digest('hex').slice(0,16),lockPath=journalPath+'.lock';let lock;
 try{lock=await fs.open(lockPath,'wx',0o600);}catch{throw Error('Another top-up is running or stopped abruptly. If none is running, check the balance with status before removing '+lockPath);}
 try{
  const post=async(amount,payment)=>{
   // A transport error may quote the request: only this fixed text leaves.
   try{return await fetchImpl(PI_ORIGIN+'/v1/session/fund?usd='+amount,{method:'POST',redirect:'error',signal:AbortSignal.timeout(120000),
    headers:{authorization:'Bearer '+apiKey,...(payment?{'payment-signature':payment}:{})}});}
   catch{throw Error(payment?'No answer from Private Inference. Run the same command again: it sends the same payment, not a second one':'Private Inference is unreachable; nothing was paid');}
  };
  let saved;
  try{saved=JSON.parse(await fs.readFile(journalPath,'utf8'));}catch(error){if(error.code!=='ENOENT')throw Error('Unreadable top-up journal '+journalPath);}
  if(saved&&(saved.account!==account||saved.from!==wallet.address||saved.usd!==usd))throw Error('An unfinished top-up of $'+saved.usd+' from '+saved.from+' is saved in '+journalPath+': finish it first with the same key, wallet and amount');
  // The margin covers a transfer PI submitted at the last moment and a clock slightly off.
  if(saved&&now()>Number(saved.validBefore)+120){
   if(await authorizationUsed({from:saved.from,nonce:saved.nonce,validBefore:saved.validBefore}))throw Error('The earlier payment was already taken on Base. Check the balance with status before removing '+journalPath);
   await fs.unlink(journalPath);saved=undefined;
  }
  if(!saved){
   const asked=await post(usd),quote=decode(asked.headers.get('payment-required'));
   if(asked.status!==402||quote?.x402Version!==2||!Array.isArray(quote.accepts))throw Error('Private Inference returned no payment quote (HTTP '+asked.status+')');
   const offer=quote.accepts.find(a=>a?.scheme==='exact'&&a.network==='eip155:'+CHAIN&&String(a.asset).toLowerCase()===USDC.toLowerCase()&&a.extra?.deposit===undefined);
   if(!offer||typeof offer.amount!=='string'||!/^[1-9][0-9]{0,17}$/.test(offer.amount)||!isAddress(offer.payTo)||!Number.isInteger(offer.maxTimeoutSeconds)||offer.maxTimeoutSeconds<=0||offer.maxTimeoutSeconds>3600)throw Error('No usable Base USDC quote');
   if(BigInt(offer.amount)>BigInt(Math.floor(maxUsd*1e6)))throw Error('The quote is above the configured top-up limit');
   const authorization={from:wallet.address,to:getAddress(offer.payTo),value:offer.amount,validAfter:'0',validBefore:String(now()+offer.maxTimeoutSeconds),nonce:hexlify(randomBytes(32))};
   const signature=await wallet.signTypedData({name:'USD Coin',version:'2',chainId:CHAIN,verifyingContract:USDC},TOP_UP_TYPES,authorization);
   saved={account,from:wallet.address,nonce:authorization.nonce,validBefore:authorization.validBefore,usd,amount:offer.amount,
    payment:Buffer.from(JSON.stringify({x402Version:2,resource:quote.resource,accepted:offer,payload:{signature,authorization}})).toString('base64')};
   const file=await fs.open(journalPath,'wx',0o600);try{await file.writeFile(JSON.stringify(saved));await file.sync();}finally{await file.close();}
  }
  const response=await post(saved.usd,saved.payment),body=await response.json().catch(()=>null);
  if(response.status===409&&body?.error?.code==='duplicate_payment'){await fs.unlink(journalPath);return {status:'already-credited',amountUsd:Number(saved.amount)/1e6};}
  if(!response.ok){
   const code=/^[a-z_]{1,40}$/.test(body?.error?.code??'')?body.error.code:'no code';
   throw Error('Private Inference did not confirm the payment (HTTP '+response.status+', '+code+'). Check the wallet\'s USDC on Base, then run the same command again: until it expires it sends the same payment');
  }
  if(!Number.isSafeInteger(body?.available))throw Error('Private Inference returned no confirmed balance; run the same command again');
  const transaction=decode(response.headers.get('payment-response'))?.transaction;
  await fs.unlink(journalPath);
  return {status:'complete',amountUsd:Number(saved.amount)/1e6,balanceUsd:body.available/1e6,transaction:/^0x[0-9a-f]{64}$/i.test(transaction??'')?transaction:null};
 }finally{await lock.close();await fs.unlink(lockPath);}
}
