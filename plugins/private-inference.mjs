import {createHash} from 'node:crypto';
import {appendFileSync,readFileSync} from 'node:fs';
import {sha256,toUtf8Bytes} from 'ethers';
import {measureBokStage} from './bok-timing.mjs';
import {price,ceilDiv} from './metering.mjs';
import {veniceFinishReason} from './venice-diagnostics.mjs';

// Private Inference (https://docs.privateinference.gg/api/chat-completions) as an
// operator-funded Bok provider. Rolling Chat still settles with the user on chain;
// this module only pays PI from the operator's own PI balance and reports the
// charge PI confirmed. It never retries a paid call; bok-fallback.mjs decides
// whether another provider may take one PI did not charge.
export const PI_ORIGIN='https://privateinference.gg';
export const PI_PROVIDER='private-inference';
// PI's own output limits: it raises a smaller max_tokens to 16 and refuses more than 32,768.
const MIN_OUTPUT_TOKENS=16,MAX_OUTPUT_TOKENS=32768;
const FIELD=21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const modelPattern=/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;   // no ':' — ':online' turns on web search
const requestIdPattern=/^req_[A-Za-z0-9_-]{1,96}$/;
const keyPattern=/^bok-[0-9a-f]{64}$/;
const tariffPattern=/^[A-Za-z0-9._-]{1,64}$/;
const integer=(n,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
const money=n=>typeof n==='string'&&/^(0|[1-9][0-9]{0,38})$/.test(n)&&BigInt(n)<2n**128n;
const usableModel=id=>typeof id==='string'&&modelPattern.test(id)&&id!=='auto';

// Closed diagnostic projection: categories, codes and ids only, never text PI or a supplier wrote.
const owned=new WeakMap();
const categories=new Set(['http-rejection','transport-unknown','response-json-invalid','charge-pending','billing-validation']);
// Error codes PI's /v1/chat/completions returns (src/api/chat.ts); a supplier's own 429 arrives as upstream_error.
const codes=new Set(['unauthorized','key_expired','key_disabled','key_limit_reached','invalid_request','invalid_privacy','unbounded_cost',
 'unsupported_parameter','unsupported_tool','model_not_available','no_session','session_closing','insufficient_funds','duplicate_request',
 'provider_unavailable','provider_unconfigured','upstream_invalid','upstream_unreachable','upstream_error','maintenance','internal_error','not_found',
 // A private session's key: its session is over or its vault is spent; and none left in the keys file.
 'session_ended','vault_exhausted','no_working_key']);
const stages=new Set(['headers','response','usage','charge','bound']);
function diagnosticError(category,{httpStatus=null,code=null,requestId=null,idempotencyKey=null,billingStage=null}={}){
 const record=Object.freeze({provider:PI_PROVIDER,category:categories.has(category)?category:'transport-unknown',
  httpStatus:Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599?httpStatus:null,
  code:typeof code==='string'&&codes.has(code)?code:null,
  requestId:typeof requestId==='string'&&requestIdPattern.test(requestId)?requestId:null,
  idempotencyKey:typeof idempotencyKey==='string'&&keyPattern.test(idempotencyKey)?idempotencyKey:null,
  billingStage:category==='billing-validation'&&stages.has(billingStage)?billingStage:null});
 const error=Error(record.category==='charge-pending'?'Private Inference has not confirmed the charge yet.':
  record.category==='billing-validation'?'Private Inference billing validation failed.':
  record.category==='http-rejection'?'Private Inference rejected the request.':
  record.category==='response-json-invalid'?'Private Inference response JSON was invalid.':'Private Inference request outcome is unknown.');
 owned.set(error,record);return error;
}
/** Only errors this module created carry a diagnostic; anything else yields null. */
export function getPrivateInferenceDiagnostic(error){return owned.get(error)??null;}

/** One logical model call of one Bok request. Derivable again from the billing
 * journal (escrow network and address, request id, call input digest, quoted
 * model and output limit), so a lost response can be found in PI's statement
 * without guessing, and two deployments sharing a PI account never collide. */
export function privateInferenceIdempotencyKey({network=null,escrow=null,requestId,inputDigest,modelId,maxTokens}){
 if((network!==null&&(typeof network!=='string'||!/^[A-Za-z0-9._:-]{1,96}$/.test(network)))||(escrow!==null&&(typeof escrow!=='string'||!/^0x[0-9a-f]{64}$/.test(escrow)))||
  typeof requestId!=='string'||!/^0x[0-9a-f]{64}$/.test(requestId)||typeof inputDigest!=='string'||!/^[0-9a-f]{64}$/.test(inputDigest)||!usableModel(modelId)||!integer(maxTokens)||!maxTokens)throw Error('Invalid idempotency binding');
 return 'bok-'+hash({v:1,provider:PI_PROVIDER,network,escrow,requestId,inputDigest,modelId,maxTokens});
}
/** A PI response that arrived with a confirmed charge but could not be journaled
 * (for example a receipt-ownership read failed): keep PI's request id. */
export function privateInferenceReceivedDiagnostic(result){
 const id=result?.billing?.kind===PI_PROVIDER?result.billing.providerId:undefined;
 return typeof id==='string'&&requestIdPattern.test(id)?Object.freeze({provider:PI_PROVIDER,category:'received-unaccounted',httpStatus:200,code:null,requestId:id,idempotencyKey:null,billingStage:null}):null;
}

/** PI transport. The key stays in this closure: it is never returned, logged or put in an error. */
export function privateInferenceClient({apiKey,fetchImpl=fetch,origin=PI_ORIGIN,timeoutMs=600000}={}){
 if(typeof apiKey!=='string'||!apiKeyPattern.test(apiKey))throw Error('Configure PI_API_KEY locally');
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1000)throw Error('Invalid Private Inference timeout');
 const send=async(resource,{method='GET',body,headers={}}={})=>fetchImpl(origin+resource,{method,redirect:'error',signal:AbortSignal.timeout(timeoutMs),
  headers:{authorization:'Bearer '+apiKey,...(body===undefined?{}:{'content-type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
 // Bounded read: an error body may echo the prompt, and only fixed fields leave this module.
 const read=async(response,limit)=>{
  const reader=response.body?.getReader();if(!reader)return null;const chunks=[];let length=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;length+=value.byteLength;if(length>limit)return null;chunks.push(value);}}
  catch{return null;}finally{try{await reader.cancel();}catch{}}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{return null;}
 };
 const json=async(resource,options)=>{
  let response;try{response=await send(resource,options);}catch{throw diagnosticError('transport-unknown');}
  const body=await read(response,1048576);
  if(response.status<200||response.status>=300)throw diagnosticError('http-rejection',{httpStatus:response.status,code:body?.error?.code});
  if(!body||typeof body!=='object')throw diagnosticError('response-json-invalid',{httpStatus:response.status});
  return body;
 };
 return {
  models:()=>json('/v1/models'),
  session:()=>json('/v1/session'),
  request:id=>{if(!requestIdPattern.test(id))throw Error('Invalid Private Inference request id');return json('/v1/requests/'+id);},
  async findRequestByIdempotencyKey(key){
   if(!keyPattern.test(key))throw Error('Invalid idempotency key');
   const rows=(await json('/v1/requests?limit=500')).data;if(!Array.isArray(rows))throw Error('Invalid Private Inference statement');
   const found=rows.filter(row=>row?.client_request_id===key);
   if(found.length>1)throw Error('Private Inference statement is ambiguous for this key');
   if(!found.length)throw Error('Private Inference request not found in the current statement');
   return found[0];
  },
  /** One POST, never repeated. Returns status, the PI headers and a bounded body. */
  async complete(body,{idempotencyKey,privacy}){
   let response;
   try{response=await send('/v1/chat/completions',{method:'POST',body,headers:{'x-pi-privacy':privacy,'idempotency-key':idempotencyKey}});}
   catch{throw diagnosticError('transport-unknown',{idempotencyKey});}
   const headers={requestId:response.headers.get('x-pi-request-id'),model:response.headers.get('x-pi-model'),privacy:response.headers.get('x-pi-privacy'),tariff:response.headers.get('x-pi-tariff')};
   return {status:response.status,headers,body:await read(response,8388608)};
  },
 };
}

const apiKeyPattern=/^pi_[A-Za-z0-9_-]{16,256}$/;

/** Keys of the operator's own private sessions on Aztec, which `pi-vault keep` (Private Inference's
 * vault-web) writes and keeps stocked: the first key not given back and not near its session's end.
 * A key given back is appended to <file>.retired by its session id; pi-vault then closes that session
 * and moves what is left of its deposit back to the operator. The file is read on every call, so a
 * key pi-vault adds is used without a restart. */
export function privateInferenceKeyFile({file,now=Date.now,renewBeforeMs=25*60000,read=p=>readFileSync(p,'utf8'),append=(p,t)=>appendFileSync(p,t,{mode:0o600})}){
 if(typeof file!=='string'||!file)throw Error('Configure PI_API_KEYS_FILE');
 const retired=new Set();
 return {
  current(){
   let keys;try{keys=JSON.parse(read(file))?.keys;}catch{return null;}
   if(!Array.isArray(keys))return null;
   // Keys given back before a restart, until pi-vault drops them from the file.
   try{for(const line of read(file+'.retired').split('\n')){try{const id=JSON.parse(line)?.id;if(typeof id==='string')retired.add(id);}catch{}}}catch{}
   const k=keys.find(k=>typeof k?.id==='string'&&/^[A-Za-z0-9-]{1,64}$/.test(k.id)&&!retired.has(k.id)&&typeof k.apiKey==='string'&&apiKeyPattern.test(k.apiKey)&&
    Number.isSafeInteger(k.expiresAt)&&k.expiresAt*1000-now()>renewBeforeMs);
   return k?{id:k.id,apiKey:k.apiKey}:null;
  },
  retire(id){if(retired.has(id))return;retired.add(id);append(file+'.retired',JSON.stringify({id})+'\n');},
 };
}

// PI refused the key itself, before holding anything: its session is over, spent or closing.
const keySpent=new Set(['unauthorized','key_expired','key_disabled','key_limit_reached','no_session','session_closing','session_ended','vault_exhausted','insufficient_funds']);

/** The PI transport over a file of session keys: the same calls as privateInferenceClient, each on
 * the current key. A key PI refuses before holding anything (no request id, a key-spent code) is given
 * back and the call goes out again on the next key (at most maxKeys in all): nothing was charged for it, and the next key
 * is another PI account, so the Idempotency-Key cannot collide. A refusal of any other kind, and any
 * call PI held, is returned as it is. The statement (/v1/requests) is not open to session keys, so a
 * call left uncertain stays held until the operator reconciles it from `pi-vault statement <session>`. */
export function rotatingPrivateInferenceClient({keys,fetchImpl=fetch,origin=PI_ORIGIN,timeoutMs=600000,minAvailableMicros=1,maxKeys=8}={}){
 const clients=new Map();
 const take=()=>{
  const k=keys.current();if(!k)return null;
  if(!clients.has(k.id))clients.set(k.id,privateInferenceClient({apiKey:k.apiKey,fetchImpl,origin,timeoutMs}));
  return {id:k.id,client:clients.get(k.id)};
 };
 const none=()=>diagnosticError('http-rejection',{httpStatus:402,code:'no_working_key'});
 const current=()=>{const t=take();if(!t)throw none();return t.client;};
 return {
  models:()=>current().models(),
  async session(){
   for(let tries=0;tries<maxKeys;tries++){
    const t=take();if(!t)break;
    let s;
    try{s=await t.client.session();}
    catch(error){const d=getPrivateInferenceDiagnostic(error);if(d?.category==='http-rejection'&&keySpent.has(d.code)){keys.retire(t.id);continue;}throw error;}
    // What the session has not been charged: a call in flight holds part of it only for a while.
    if(s?.status==='open'&&integer(s.funded)&&integer(s.charged)&&s.funded-s.charged>=minAvailableMicros)return s;
    keys.retire(t.id);
   }
   throw none();
  },
  request:id=>current().request(id),
  findRequestByIdempotencyKey:key=>current().findRequestByIdempotencyKey(key),
  async complete(body,options){
   for(let tries=0;tries<maxKeys;tries++){
    const t=take();if(!t)break;
    const reply=await t.client.complete(body,options);
    if(reply.status>=400&&reply.status<500&&reply.headers.requestId===null&&keySpent.has(reply.body?.error?.code)){keys.retire(t.id);continue;}
    return reply;
   }
   return {status:402,headers:{requestId:null,model:null,privacy:null,tariff:null},body:{error:{code:'no_working_key'}}};
  },
 };
}

/** The highest rate of each kind PI publishes for this model at this privacy
 * level, in the 1e-9 units of metering.mjs. Long-context and cache-write rates
 * are dearer than plain input, so the bound prices every input token at the
 * dearest input-side rate and every output token at the dearest output rate. */
function boundRates(spec,privacy){
 const offer=spec?.pricing?.[privacy];
 if(!offer||!Number.isSafeInteger(spec.context_length)||spec.context_length<=0)return null;
 const tiers=[offer,...(offer.long_context?[offer.long_context]:[])];
 const rate=value=>{if(typeof value!=='number'||!Number.isFinite(value)||value<0)throw Error('Unsupported model price');return price(String(value));};
 const max=values=>values.reduce((a,b)=>a>b?a:b);
 try{
  const input=max(tiers.flatMap(t=>[t.input_usd_per_m,t.cached_input_usd_per_m??t.input_usd_per_m,t.cache_write_usd_per_m??t.input_usd_per_m].map(rate)));
  const output=max(tiers.map(t=>rate(t.output_usd_per_m)));
  // Every published rate, ordinary and long-context, for the summary-is-cheaper comparison.
  const kinds=t=>[t.input_usd_per_m,t.output_usd_per_m,t.cached_input_usd_per_m??t.input_usd_per_m,t.cache_write_usd_per_m??t.input_usd_per_m].map(rate);
  const plain=[...kinds(offer),...kinds(offer.long_context??offer)];
  return {inputBound:spec.context_length,input,output,plain};
 }catch{return null;}
}

/** Billing facts PI confirmed for one call, bound to the journaled PI quote.
 * The charge is PI's own (charged_micros), never recomputed from tokens: it
 * must be a whole number of micro-dollars within the quoted maximum. */
export function validatePrivateInferenceBilling(value,quote){
 const {kind,providerId,modelId,promptTokens,completionTokens,charge,tariff,receipt}=value??{};
 if(quote?.provider!==PI_PROVIDER||kind!==PI_PROVIDER||typeof providerId!=='string'||!requestIdPattern.test(providerId)||modelId!==quote.modelId||
  !integer(promptTokens,quote.inputBound)||!integer(completionTokens,quote.maxTokens)||!money(charge)||(tariff!==null&&(typeof tariff!=='string'||!tariffPattern.test(tariff))))throw Error('Invalid provider billing record');
 if(BigInt(charge)>quote.maximum)throw Error('Provider billing charge exceeds the quoted maximum');
 const facts={kind,providerId,modelId,promptTokens,completionTokens,charge,tariff};
 const expected='0x'+(BigInt(sha256(toUtf8Bytes(JSON.stringify(facts))))%FIELD).toString(16).padStart(64,'0');
 if(BigInt(expected)===0n||(receipt!==undefined&&receipt!==expected))throw Error('Provider billing receipt mismatch');
 return {...facts,receipt:expected};
}

/** Reconciliation input from PI's own statement (GET /v1/requests/{id}) for a
 * call whose response was lost or whose charge was still pending. Only a final
 * row of the exact original request counts: charged, or released or written off at zero. */
export function privateInferenceBillingFromStatement({row,quote,idempotencyKey,privacy='zdr'}){
 if(!row||typeof row!=='object')throw Error('Private Inference statement row required');
 if(row.client_request_id!==idempotencyKey||!keyPattern.test(idempotencyKey))throw Error('Statement row is not the original request');
 if(row.model!==quote.modelId||row.privacy!==privacy)throw Error('Statement row model or privacy changed');
 if(row.status==='released'||row.status==='written_off'){
  if(row.charged!==0)throw Error('Released request carries a charge');
  return validatePrivateInferenceBilling({kind:PI_PROVIDER,providerId:row.id,modelId:row.model,promptTokens:0,completionTokens:0,charge:'0',tariff:row.tariff_version??null},quote);
 }
 if(row.status!=='charged')throw Error('Private Inference charge is not final');
 if(!integer(row.charged))throw Error('Invalid statement charge');
 return validatePrivateInferenceBilling({kind:PI_PROVIDER,providerId:row.id,modelId:row.model,promptTokens:row.input_tokens??0,completionTokens:row.output_tokens??0,charge:String(row.charged),tariff:row.tariff_version??null},quote);
}

// Summary calls carry the same policy fields as for Venice. PI has no portable
// way to switch reasoning off, so the field is checked but not forwarded; the
// cost bound does not depend on it (output is capped by max_tokens).
/** Input tokens the quote pays for.
 * - The catalog's context_length is the standard offer's when there is one; a
 *   ZDR route may accept a longer prompt. So the bound is also at least what Bok
 *   actually sends: one token per byte of the request JSON, plus room for the
 *   chat template (no tokenizer encodes text in fewer than one byte a token).
 * - PI rounds input and output up separately (src/tariff.ts charge), which can
 *   come to one micro-dollar more than one rounding of the sum. The margin adds
 *   input tokens worth at least one micro-dollar at the bound rate. */
function inputTokenBound(rates,input,modelId){
 const sent=Buffer.byteLength(JSON.stringify(completionBody(input,modelId,MAX_OUTPUT_TOKENS)))+4096+64*((input.messages?.length??0)+(input.tools?.length??0));
 const margin=rates.input>0n?Number(ceilDiv(1000000000n,rates.input)):0;
 const bound=Math.max(rates.inputBound,sent)+margin;
 if(!Number.isSafeInteger(bound)||bound>1000000000)throw Object.assign(Error('Unsupported model cost bound'),{code:'MODEL_UNAVAILABLE'});
 return bound;
}
const cheaper=(summary,main)=>!summary.plain.some((r,i)=>r>main.plain[i])&&summary.plain.some((r,i)=>r<main.plain[i]);
// The operator's PI balance session: open, with its funded and charged totals.
function sessionCredit(session){
 if(session?.status!=='open'||!integer(session.funded)||!integer(session.charged)||!integer(session.available))throw Error('Operator Private Inference session is not open');
 return BigInt(session.funded)-BigInt(session.charged);
}
function checkSummaryPolicy(input){
 if(!Object.hasOwn(input,'reasoningEffort'))return;
 if(input.reasoningEffort!=='none'||!Object.hasOwn(input,'cheaperThan')||!Array.isArray(input.tools)||input.tools.length)throw Error('Invalid summary reasoning policy');
}
function completionBody(input,modelId,maxTokens){
 return {model:modelId,messages:input.messages,...(Array.isArray(input.tools)&&input.tools.length?{tools:input.tools}:{}),max_tokens:maxTokens,stream:false};
}

/** Same port as veniceMeteredProvider: canFitInput, quote, execute, invocation. */
export function privateInferenceMeteredProvider({client,model,privacy='zdr',requestId,network,escrow}){
 if(!usableModel(model))throw Error('Configure an explicit Private Inference model (not auto, no :online)');
 if(privacy!=='zdr')throw Error('Only ZDR is supported for Bok');
 const holds=new Map();let readiness=Promise.resolve();
 const specFor=(catalog,modelId)=>usableModel(modelId)?catalog?.data?.find(m=>m?.id===modelId)??null:null;
 function scoped({catalogue,requestId,network,escrow}){
  const quote=async(input,available)=>{
   const modelId=input.modelId??model;checkSummaryPolicy(input);
   if(!usableModel(modelId))throw Object.assign(Error('Unsupported model'),{code:'MODEL_UNAVAILABLE'});
   const catalog=await catalogue();const rates=boundRates(specFor(catalog,modelId),privacy);
   if(!rates)throw Object.assign(Error('Unsupported model cost bound'),{code:'MODEL_UNAVAILABLE'});
   const inputBound=inputTokenBound(rates,input,modelId);
   if(!integer(input.maxTokens)||input.maxTokens<MIN_OUTPUT_TOKENS)throw Error('Requested output limit is below Private Inference minimum');
   if(typeof available!=='bigint'||available<=0n)throw Error('Invalid invocation credit budget');
   const cost=tokens=>ceilDiv(BigInt(inputBound)*rates.input+BigInt(tokens)*rates.output,1000000000n);
   const minimum=cost(MIN_OUTPUT_TOKENS);
   const insufficient=()=>Object.assign(Error('Insufficient plugin balance'),{code:'INSUFFICIENT_BALANCE',userMessage:'This model needs at least '+(Number(minimum)/1e6).toFixed(6)+' USDC available to reserve a call. Only actual usage is charged; unused funds return to your balance.'});
   if(available<minimum)throw insufficient();
   const inputCost=BigInt(inputBound)*rates.input;
   const affordable=rates.output===0n?BigInt(MAX_OUTPUT_TOKENS):(available*1000000000n-inputCost)/rates.output;
   const maxTokens=Number([affordable,BigInt(input.maxTokens),BigInt(MAX_OUTPUT_TOKENS)].reduce((a,b)=>a<b?a:b));
   if(maxTokens<MIN_OUTPUT_TOKENS)throw insufficient();
   const q={provider:PI_PROVIDER,modelId,inputBound,maxTokens,inputPrice:rates.input,outputPrice:rates.output,cachePrice:null,maximum:cost(maxTokens)};
   if(q.maximum>available)throw insufficient();
   if(Object.hasOwn(input,'cheaperThan')){
    const primary=input.cheaperThan??model,main=boundRates(specFor(catalog,primary),privacy);
    if(!main||primary===modelId)throw Error('Summary model must be cheaper');
    if(!cheaper(rates,main))throw Error('Summary model must be cheaper');
   }
   return q;
  };
  const execute=async(input,quote)=>{
   if(quote?.provider!==PI_PROVIDER||!usableModel(quote.modelId))throw Error('Private Inference quote required');
   const idempotencyKey=privateInferenceIdempotencyKey({network:network??null,escrow:escrow??null,requestId:requestId??'0x'+'0'.repeat(64),inputDigest:hash(input),modelId:quote.modelId,maxTokens:quote.maxTokens});
   const reply=await measureBokStage('provider.completion',()=>client.complete(completionBody(input,quote.modelId,quote.maxTokens),{idempotencyKey,privacy}));
   const {status,headers,body}=reply;
   const headerId=typeof headers.requestId==='string'&&requestIdPattern.test(headers.requestId)?headers.requestId:null;
   if(status<200||status>=300)throw diagnosticError('http-rejection',{httpStatus:status,code:body?.error?.code,requestId:headerId,idempotencyKey});
   if(!body||typeof body!=='object')throw diagnosticError('response-json-invalid',{httpStatus:status,requestId:headerId,idempotencyKey});
   const fail=(billingStage,requestId=headerId)=>diagnosticError('billing-validation',{httpStatus:status,billingStage,requestId,idempotencyKey});
   const pi=body.pi;
   // The body's id is the one PI's statement knows; it must agree with the header.
   if(!headerId||pi?.request_id!==headerId)throw fail('headers',null);
   if(headers.model!==quote.modelId||headers.privacy!==privacy||(headers.tariff!==null&&!tariffPattern.test(headers.tariff)))throw fail('headers');
   if(pi.pending===true)throw diagnosticError('charge-pending',{httpStatus:status,requestId:headerId,idempotencyKey});
   const message=body.choices?.[0]?.message,usage=body.usage;
   if(pi.pending!==false||message?.role!=='assistant')throw fail('response');
   if(!integer(usage?.prompt_tokens)||!integer(usage?.completion_tokens))throw fail('usage');
   if(usage.prompt_tokens>quote.inputBound||usage.completion_tokens>quote.maxTokens)throw fail('bound');
   if(!integer(pi.charged_micros))throw fail('charge');
   let billing;
   try{billing=validatePrivateInferenceBilling({kind:PI_PROVIDER,providerId:headerId,modelId:quote.modelId,promptTokens:usage.prompt_tokens,completionTokens:usage.completion_tokens,charge:String(pi.charged_micros),tariff:headers.tariff},quote);}
   catch{throw fail('bound');}
   const finishReason=veniceFinishReason(body.choices[0].finish_reason);
   return {message,charge:BigInt(billing.charge),receipt:billing.receipt,billing,...(finishReason?{finishReason}:{})};
  };
  const canFitInput=async input=>{
   const modelId=input.modelId??model,rates=boundRates(specFor(await catalogue(),modelId),privacy);
   if(!rates||!integer(input.maxTokens)||input.maxTokens<MIN_OUTPUT_TOKENS)return false;
   // At least one token per byte of the exact outgoing JSON, plus the output limit.
   const maxTokens=Math.min(input.maxTokens,MAX_OUTPUT_TOKENS);
   return Buffer.byteLength(JSON.stringify(completionBody(input,modelId,maxTokens)))+maxTokens<=rates.inputBound;
  };
  return {providerKind:PI_PROVIDER,quote,execute,canFitInput};
 }
 let shared;
 const fresh=()=>shared??=(measureBokStage('provider.catalogue',()=>client.models()).finally(()=>{shared=undefined;}));
 const base=scoped({catalogue:fresh,requestId,network,escrow});
 return {
  ...base,
  /** Startup check, no paid call: both models have a ZDR offer PI can price, the
   * summary model is cheaper at every published rate, and the key reads an open
   * balance session with credit. A key's own spending limit is not readable here. */
  async assertReady({summaryModel}={}){
   const catalog=await client.models(),main=boundRates(specFor(catalog,model),privacy),summary=summaryModel===undefined?null:boundRates(specFor(catalog,summaryModel),privacy);
   if(!main||(summaryModel!==undefined&&!summary))throw Error('Private Inference model has no priced ZDR offer');
   if(summary&&!cheaper(summary,main))throw Error('PI_SUMMARY_MODEL must be cheaper than PI_MODEL at every published rate');
   let session;
   try{session=await client.session();}catch(error){throw Error('Private Inference key rejected or no balance session ('+(getPrivateInferenceDiagnostic(error)?.httpStatus??'network')+')',{cause:error});}
   if(sessionCredit(session)<=0n||session.available<=0)throw Error('Operator Private Inference session has no credit');
  },
  /** One admitted Bok request: one catalogue snapshot and one operator-credit
   * allocation. Concurrent requests cannot both count the same PI balance. */
  invocation({requestId:invocationId,network:invocationNetwork,escrow:invocationEscrow}={}){
   let budget,remaining=0n,closed=false,inflight=false,uncertain=0n,admission,snapshot;
   const key=Symbol('private inference invocation');
   const one=scoped({catalogue:()=>snapshot??=client.models().then(structuredClone),requestId:invocationId,network:invocationNetwork,escrow:invocationEscrow});
   const admit=()=>{
    if(admission)return admission;
    admission=readiness.then(async()=>{
     const held=[...holds.values()].reduce((a,b)=>a+b,0n),session=await measureBokStage('provider.balance',()=>client.session());
     // funded - charged, minus every Bok allocation in this process. PI's own `held`
     // already includes our in-flight calls, so it is not subtracted a second time;
     // PI still refuses at dispatch (402, before any hold) if others spent the balance.
     let credit;try{credit=sessionCredit(session);}catch{throw Error('Operator Private Inference credit needs funding');}
     if(credit-held<budget)throw Error('Operator Private Inference credit needs funding');
     if(closed)throw Error('Provider invocation closed');
     remaining=budget;holds.set(key,remaining);
    });
    readiness=admission.catch(()=>{});return admission;
   };
   // PI refused before holding anything (no request id, balance/key-limit/duplicate):
   // nothing can have been charged, so the allocation need not stay held here.
   // PI answers a request it held with x-pi-request-id, except 502 upstream_unreachable,
   // which it leaves pending; so only a 4xx without an id, or maintenance, proves no hold.
   const tookNoHold=error=>{const d=getPrivateInferenceDiagnostic(error);return d?.category==='http-rejection'&&d.requestId===null&&(d.httpStatus>=400&&d.httpStatus<500||d.httpStatus===503&&d.code==='maintenance');};
   return {
    providerKind:PI_PROVIDER,
    canFitInput(input){if(closed)throw Error('Provider invocation closed');return one.canFitInput(input);},
    async quote(input,available){
     if(closed||inflight||uncertain)throw Error('Provider invocation unavailable');
     if(typeof available!=='bigint'||available<=0n||available>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Invalid invocation credit budget');
     if(budget!==undefined&&available>budget)throw Error('Invocation credit budget increased');
     return one.quote(input,available);
    },
    async beforeDispatch(quote,available){
     if(closed||inflight||uncertain)throw Error('Provider invocation unavailable');
     if(budget===undefined){if(typeof available!=='bigint'||available<=0n||available>BigInt(Number.MAX_SAFE_INTEGER))throw Error('Invalid invocation credit budget');budget=available;}
     await admit();
     if(typeof quote?.maximum!=='bigint'||quote.maximum<=0n||quote.maximum>remaining)throw Error('Operator Private Inference credit unavailable');
    },
    async execute(input,quote){
     if(closed||inflight||uncertain||!admission||quote.maximum>remaining)throw Error('Operator Private Inference credit unavailable');
     inflight=true;
     try{await admission;const result=await one.execute(input,quote);remaining-=result.charge;holds.set(key,remaining);return result;}
     catch(error){if(!tookNoHold(error))uncertain=quote.maximum;throw error;}
     finally{inflight=false;}
    },
    /** True only when PI cannot have charged this failed call: it refused before
     * holding anything, or held it and its own statement shows it released at zero.
     * 409 duplicate_request is about an earlier call that may have been charged. */
    async provesUncharged(error){
     const d=getPrivateInferenceDiagnostic(error);if(d?.category!=='http-rejection')return false;
     if(d.requestId===null)return tookNoHold(error)&&([401,402,403,404,429].includes(d.httpStatus)||d.code==='maintenance');
     if(d.httpStatus!==429&&d.httpStatus<500)return false;
     let row;try{row=await client.request(d.requestId);}catch{return false;}
     if(row?.id!==d.requestId||row.client_request_id!==d.idempotencyKey||row.status!=='released'||row.charged!==0)return false;
     uncertain=0n;return true;
    },
    close(){
     if(inflight)throw Error('Provider invocation is still executing');closed=true;
     // A possibly charged call keeps its maximum held until reconciliation.
     if(uncertain)holds.set(key,uncertain);else holds.delete(key);
    },
   };
  },
 };
}
