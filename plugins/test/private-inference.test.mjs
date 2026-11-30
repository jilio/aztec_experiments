// Private Inference as an opt-in Bok provider. Every network call goes to an
// in-process stub with synthetic data: no key, no spending, no external service.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {privateInferenceClient,privateInferenceMeteredProvider,privateInferenceIdempotencyKey,validatePrivateInferenceBilling,
 privateInferenceBillingFromStatement,getPrivateInferenceDiagnostic} from '../private-inference.mjs';
import {validateProviderBilling} from '../provider-billing.mjs';
import {validateVeniceBilling} from '../venice-metered.mjs';
import {selectBokProvider,runHostedService} from '../main.mjs';
import {runPrivateBokRequest,reconcileHostedBilling} from '../escrow-service.mjs';
import {bokReceiptClaims} from '../private-bok-metering.mjs';
import {createAgent} from '../agent.mjs';
import {bokRunner} from '../bok.mjs';

const KEY='pi_synthetic_test_key_not_real';
const MODEL='synthetic/tool-model',SUMMARY='synthetic/summary-model';
const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const f=n=>'0x'+BigInt(n).toString(16).padStart(64,'0');
const zdr=(input,output,extra={})=>({input_usd_per_m:input,output_usd_per_m:output,cached_input_usd_per_m:input/10,cache_write_usd_per_m:input*1.25,long_context:null,providers:['synthetic'],dearer:[],images:false,extras:{},...extra});
function catalog(){
 return {object:'list',tariff:'t2_synthetic',data:[
  // Long-context rates are dearer: the bound must take the highest rate of every kind.
  {id:MODEL,object:'model',context_length:200000,pricing:{standard:zdr(0.5,2),zdr:zdr(0.5,2,{long_context:{min_prompt_tokens:100000,input_usd_per_m:1,output_usd_per_m:4,cached_input_usd_per_m:0.1,cache_write_usd_per_m:1.25}}),private:null}},
  {id:SUMMARY,object:'model',context_length:100000,pricing:{standard:zdr(0.1,0.4),zdr:zdr(0.1,0.4),private:null}},
  {id:'synthetic/standard-only',object:'model',context_length:100000,pricing:{standard:zdr(0.1,0.4),zdr:null,private:null}},
  {id:'synthetic/odd-price',object:'model',context_length:100000,pricing:{standard:null,zdr:zdr(1e-10,0.4),private:null}},
 ]};
}
// The bound for MODEL: the 200,000-token context plus one token of rounding margin (worth at least one
// micro-dollar) at 1.25 $/M (long-context cache write), plus the output at 4 $/M.
const bound=maxTokens=>(200001n*1250000000n+BigInt(maxTokens)*4000000000n+999999999n)/1000000000n;

/** A local PI: records every request, answers from a queue, never forwards anything. */
function stubPi({responses=[],available=50000000,statement=[]}={}){
 const calls=[],queue=[...responses];let requestNumber=0;const stub={};
 const json=(body,status=200,headers={})=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json',...headers}});
 const fetchImpl=async(url,init={})=>{
  const u=new URL(url),headers=Object.fromEntries(new Headers(init.headers).entries());
  const body=init.body===undefined?undefined:JSON.parse(init.body);
  calls.push({url:String(url),path:u.pathname+u.search,method:init.method??'GET',headers,body,redirect:init.redirect});
  if(u.origin!=='https://privateinference.gg')throw Error('Unexpected host '+u.origin);
  if(u.pathname==='/v1/models')return json(stub.catalogOverride??catalog());
  if(headers.authorization!=='Bearer '+KEY)return json({error:{code:'unauthorized'}},401);
  if(u.pathname==='/v1/session')return json(stub.session??{session_id:'ses_synthetic',status:'open',funded:available,held:0,charged:0,available,expires_at:0});
  if(u.pathname==='/v1/requests')return json({session:{},data:statement});
  if(u.pathname.startsWith('/v1/requests/')){const row=statement.find(r=>r.id===u.pathname.slice(13));return row?json(row):json({error:{code:'not_found'}},404);}
  if(u.pathname==='/v1/chat/completions'){
   const next=queue.shift();if(!next)throw Error('No synthetic response queued');
   if(next.throws)throw next.throws;
   const id=next.requestId??'req_synthetic'+String(++requestNumber).padStart(5,'0');
   const h={'x-pi-request-id':id,'x-pi-model':next.model??body.model,'x-pi-privacy':next.privacy??'zdr','x-pi-provider':'synthetic','x-pi-tariff':'t2_synthetic','x-pi-hold-micros':'1000',...(next.headers??{})};
   if(next.status&&next.status!==200)return json(next.body??{error:{code:'rejected'}},next.status,next.noId?{}:h);
   const choice={index:0,message:next.message??{role:'assistant',content:'synthetic answer'},finish_reason:next.finishReason??'stop'};
   return json({id:'synthetic-upstream',object:'chat.completion',model:body.model,choices:[choice],usage:{prompt_tokens:next.promptTokens??120,completion_tokens:next.completionTokens??30,total_tokens:150},
    pi:{request_id:next.bodyRequestId??id,charged_micros:next.pending?null:next.charge??90,pending:next.pending===true}},200,h);
  }
  return json({error:{code:'not_found'}},404);
 };
 return Object.assign(stub,{fetchImpl,calls,posts:()=>calls.filter(c=>c.path==='/v1/chat/completions')});
}
const client=pi=>privateInferenceClient({apiKey:KEY,fetchImpl:pi.fetchImpl});
const provider=(pi,options={})=>privateInferenceMeteredProvider({client:client(pi),model:MODEL,...options});
const input=(extra={})=>({messages:[{role:'user',content:'hello'}],tools:[],maxTokens:1500,...extra});

test('PI quote bounds the call by the highest published rate of every kind before any paid request',async()=>{
 const pi=stubPi(),p=provider(pi),q=await p.quote(input(),2000000n);
 assert.deepEqual({...q},{provider:'private-inference',modelId:MODEL,inputBound:200001,maxTokens:1500,inputPrice:1250000000n,outputPrice:4000000000n,cachePrice:null,maximum:bound(1500)});
 assert.equal(pi.posts().length,0);
 // The output limit never goes above PI's 32,768 nor below its 16-token floor.
 assert.equal((await p.quote(input({maxTokens:65536}),50000000n)).maxTokens,32768);
 await assert.rejects(p.quote(input({maxTokens:15}),2000000n),/output limit/i);
 // Too little budget for the bound: refused with the existing user-facing code, before the network.
 await assert.rejects(p.quote(input(),bound(16)-1n),e=>e.code==='INSUFFICIENT_BALANCE'&&/USDC/.test(e.userMessage));
 // The output limit shrinks to what the budget covers, never past it.
 const tight=await p.quote(input(),bound(100));assert.equal(tight.maxTokens,100);assert.equal(tight.maximum,bound(100));
 assert.equal(pi.posts().length,0);
});

test('PI quote refuses what it cannot price: auto, web search, no ZDR offer, unknown model, unparsable price',async()=>{
 const pi=stubPi();
 for(const model of ['auto','synthetic/tool-model:online','synthetic/standard-only','synthetic/missing','synthetic/odd-price'])
  await assert.rejects(provider(pi).quote(input({modelId:model}),2000000n),/model|price|bound/i,model);
 assert.throws(()=>privateInferenceMeteredProvider({client:client(pi),model:'auto'}),/model/i);
 assert.equal(pi.posts().length,0);
});

test('PI call: Bearer key, ZDR, stable Idempotency-Key, function tools, no web search, no redirect',async()=>{
 const pi=stubPi({responses:[{charge:90}]}),p=provider(pi,{requestId:f(2)});
 const call=input({tools:[{type:'function',function:{name:'read_file',parameters:{type:'object'}}}]}),q=await p.quote(call,2000000n);
 const result=await p.execute(call,q);
 const [post]=pi.posts();
 assert.equal(post.method,'POST');assert.equal(post.url,'https://privateinference.gg/v1/chat/completions');assert.equal(post.redirect,'error');
 assert.equal(post.headers.authorization,'Bearer '+KEY);assert.equal(post.headers['x-pi-privacy'],'zdr');
 assert.equal(post.headers['idempotency-key'],privateInferenceIdempotencyKey({requestId:f(2),inputDigest:sha(call),modelId:MODEL,maxTokens:1500}));
 assert.deepEqual(post.body,{model:MODEL,messages:call.messages,tools:call.tools,max_tokens:1500,stream:false});
 assert.equal(post.headers['x-pi-provider'],undefined);
 assert.equal(result.charge,90n);assert.equal(result.billing.providerId,'req_synthetic00001');assert.equal(result.billing.kind,'private-inference');
 assert.equal(result.receipt,validatePrivateInferenceBilling(result.billing,q).receipt);
 // The key is the same for the same logical call and differs for another request.
 assert.equal(privateInferenceIdempotencyKey({requestId:f(2),inputDigest:sha(call),modelId:MODEL,maxTokens:1500}),post.headers['idempotency-key']);
 assert.notEqual(privateInferenceIdempotencyKey({requestId:f(3),inputDigest:sha(call),modelId:MODEL,maxTokens:1500}),post.headers['idempotency-key']);
 assert.match(post.headers['idempotency-key'],/^bok-[0-9a-f]{64}$/);
 // An empty tool list is left out, as for Venice.
 assert.equal(Object.hasOwn(post.body,'plugins'),false);
});

test('PI outcomes that are not a confirmed charge stop after one request and keep what reconciliation needs',async()=>{
 const cases=[
  ['pending charge',{pending:true},{category:'charge-pending',requestId:'req_synthetic00001'}],
  ['charge above the bound',{charge:Number(bound(1500))+1},{category:'billing-validation',requestId:'req_synthetic00001'}],
  ['output past the limit',{completionTokens:1501},{category:'billing-validation',requestId:'req_synthetic00001'}],
  ['other model answered',{model:'synthetic/other'},{category:'billing-validation',requestId:'req_synthetic00001'}],
  ['not ZDR',{privacy:'standard'},{category:'billing-validation',requestId:'req_synthetic00001'}],
  ['ids disagree',{bodyRequestId:'req_other'},{category:'billing-validation',requestId:null}],
  ['out of balance',{status:402,body:{error:{code:'insufficient_funds',message:'PRIVATE_SENTINEL'}},noId:true},{category:'http-rejection',httpStatus:402,code:'insufficient_funds',requestId:null}],
  ['supplier rate limit',{status:429,body:{error:{code:'upstream_error',message:'PRIVATE_SENTINEL',upstream_status:429}}},{category:'http-rejection',httpStatus:429,code:'upstream_error',requestId:'req_synthetic00001'}],
  ['key spending limit',{status:403,body:{error:{code:'key_limit_reached',message:'PRIVATE_SENTINEL'}},noId:true},{category:'http-rejection',httpStatus:403,code:'key_limit_reached',requestId:null}],
  ['unknown code',{status:400,body:{error:{code:'PRIVATE_SENTINEL'}},noId:true},{category:'http-rejection',httpStatus:400,code:null,requestId:null}],
  ['key reused',{status:409,body:{error:{code:'duplicate_request'}},noId:true},{category:'http-rejection',httpStatus:409,code:'duplicate_request',requestId:null}],
  ['lost response',{throws:Object.assign(Error('PRIVATE_SENTINEL socket hang up'),{name:'TypeError'})},{category:'transport-unknown',requestId:null}],
  ['timeout',{throws:new DOMException('PRIVATE_SENTINEL','TimeoutError')},{category:'transport-unknown',requestId:null}],
 ];
 for(const [name,response,expected]of cases){
  const pi=stubPi({responses:[response,{charge:1}]}),p=provider(pi,{requestId:f(2)}),q=await p.quote(input(),2000000n);
  const error=await p.execute(input(),q).then(()=>assert.fail(name),e=>e);
  const d=getPrivateInferenceDiagnostic(error);
  assert(d,name);for(const [k,v]of Object.entries(expected))assert.deepEqual(d[k],v,name+': '+k);
  assert.equal(d.idempotencyKey,pi.posts()[0].headers['idempotency-key'],name);
  assert.equal(pi.posts().length,1,name+': no second paid call');
  assert.doesNotMatch(JSON.stringify(d)+error.message,/PRIVATE_SENTINEL|pi_synthetic/,name);
 }
});

test('PI billing records are bound to a PI quote; Venice records keep their exact validation',()=>{
 const piQuote={provider:'private-inference',modelId:MODEL,inputBound:200000,maxTokens:1500,inputPrice:1250000000n,outputPrice:4000000000n,cachePrice:null,maximum:bound(1500)};
 const veniceQuote={modelId:'fixture',inputBound:100,maxTokens:10,inputPrice:1000000000n,outputPrice:1000000000n,cachePrice:null,maximum:110n};
 const venice={providerId:'synthetic-1',modelId:'fixture',promptTokens:4,completionTokens:2,cachedTokens:0,inputPrice:'1000000000',outputPrice:'1000000000',cachePrice:null,charge:'6'};
 assert.deepEqual(validateProviderBilling(venice,veniceQuote),validateVeniceBilling(venice,veniceQuote));
 const record={kind:'private-inference',providerId:'req_synthetic00001',modelId:MODEL,promptTokens:120,completionTokens:30,charge:'90',tariff:'t2_synthetic'};
 const billing=validateProviderBilling(record,piQuote);assert.equal(billing.charge,'90');assert.match(billing.receipt,/^0x[0-9a-f]{64}$/);
 assert.deepEqual(validateProviderBilling(billing,piQuote),billing);
 assert.throws(()=>validateProviderBilling(record,veniceQuote));
 assert.throws(()=>validateProviderBilling(venice,piQuote));
 assert.throws(()=>validateProviderBilling({...record,charge:String(bound(1500)+1n)},piQuote),/charge/);
 assert.throws(()=>validateProviderBilling({...record,modelId:'synthetic/other'},piQuote));
 assert.throws(()=>validateProviderBilling({...record,completionTokens:1501},piQuote));
 assert.throws(()=>validateProviderBilling({...billing,receipt:'0x'+'1'.repeat(64)},piQuote),/receipt/);
});

test('PI statement reconciliation accepts only a final charge or release of the exact original request',()=>{
 const quote={provider:'private-inference',modelId:MODEL,inputBound:200000,maxTokens:1500,inputPrice:1250000000n,outputPrice:4000000000n,cachePrice:null,maximum:bound(1500)};
 const key='bok-'+'a'.repeat(64);
 const row={id:'req_synthetic00009',session_id:'ses_synthetic',client_request_id:key,model:MODEL,provider:'synthetic',privacy:'zdr',tariff_version:'t2_synthetic',status:'charged',hold:1000,charged:77,input_tokens:100,output_tokens:20,max_tokens:1500,upstream_id:null,error:null,routing:null,created_at:1,finished_at:2,extras:null};
 const billing=privateInferenceBillingFromStatement({row,quote,idempotencyKey:key});
 assert.deepEqual({providerId:billing.providerId,charge:billing.charge},{providerId:'req_synthetic00009',charge:'77'});
 assert.equal(privateInferenceBillingFromStatement({row:{...row,status:'released',charged:0,input_tokens:null,output_tokens:null},quote,idempotencyKey:key}).charge,'0');
 // A stranded request PI later charged at its hold has no token counts: the charge still binds.
 assert.equal(privateInferenceBillingFromStatement({row:{...row,charged:1000,input_tokens:null,output_tokens:null},quote,idempotencyKey:key}).charge,'1000');
 for(const bad of [{status:'pending'},{status:'held'},{model:'synthetic/other'},{privacy:'standard'},{client_request_id:'bok-'+'b'.repeat(64)},{charged:Number(bound(1500))+1},{status:'released',charged:5}])
  assert.throws(()=>privateInferenceBillingFromStatement({row:{...row,...bad},quote,idempotencyKey:key}),undefined,JSON.stringify(bad));
});

test('PI statement lookup by Idempotency-Key needs exactly one matching request',async()=>{
 const key='bok-'+'c'.repeat(64),row={id:'req_synthetic00010',client_request_id:key};
 assert.deepEqual(await client(stubPi({statement:[row,{id:'req_x',client_request_id:'other'}]})).findRequestByIdempotencyKey(key),row);
 await assert.rejects(client(stubPi({statement:[]})).findRequestByIdempotencyKey(key),/not found/i);
 await assert.rejects(client(stubPi({statement:[row,{...row,id:'req_dup'}]})).findRequestByIdempotencyKey(key),/ambiguous/i);
 assert.deepEqual(await client(stubPi({statement:[row]})).request('req_synthetic00010'),row);
});

test('PI invocation checks operator credit before dispatch and never allocates the same credit twice',async()=>{
 const pi=stubPi({available:Number(bound(1500))*2-1,responses:[{charge:90}]}),p=provider(pi);
 const a=p.invocation({requestId:f(2)}),b=p.invocation({requestId:f(3)});
 const qa=await a.quote(input(),bound(1500)*2n);await a.beforeDispatch(qa,bound(1500));
 // The first invocation holds its whole budget until it closes; the second cannot reuse it.
 const qb=await b.quote(input(),bound(1500));await assert.rejects(b.beforeDispatch(qb,bound(1500)),/credit|fund/i);
 assert.equal(pi.posts().length,0);
 await a.execute(input(),qa);a.close();
 const c=p.invocation({requestId:f(4)}),qc=await c.quote(input(),bound(1500));await c.beforeDispatch(qc,bound(1500));c.close();b.close();
 // An empty operator account refuses before the paid call.
 const empty=stubPi({available:0}),e=provider(empty).invocation({requestId:f(5)}),qe=await e.quote(input(),bound(1500));
 await assert.rejects(e.beforeDispatch(qe,bound(1500)),/credit|fund/i);assert.equal(empty.posts().length,0);
});

test('selectBokProvider: Venice stays the default; PI is explicit and refuses a broken configuration',()=>{
 assert.equal(selectBokProvider({}).kind,'venice');
 assert.equal(selectBokProvider({BOK_PROVIDER:'venice'}).kind,'venice');
 const env={BOK_PROVIDER:'private-inference',PI_API_KEY:KEY,PI_MODEL:MODEL,PI_SUMMARY_MODEL:SUMMARY};
 const selected=selectBokProvider(env);assert.equal(selected.kind,'private-inference');assert.equal(selected.summaryModelId,SUMMARY);
 for(const broken of [{PI_API_KEY:undefined},{PI_API_KEY:'not-a-pi-key'},{PI_MODEL:undefined},{PI_MODEL:'auto'},{PI_MODEL:MODEL+':online'},{PI_SUMMARY_MODEL:undefined},{PI_PRIVACY:'standard'}])
  assert.throws(()=>selectBokProvider({...env,...broken}),undefined,JSON.stringify(Object.keys(broken)));
 assert.throws(()=>selectBokProvider({BOK_PROVIDER:'openai'}),/BOK_PROVIDER/);
 // The key never appears in what selection reports.
 assert.doesNotMatch(JSON.stringify(selected),/pi_synthetic/);
});

test('the legacy hosted flow refuses a PI selection instead of quietly using Venice',async()=>{
 let fetched=0;const fetchBefore=globalThis.fetch;globalThis.fetch=async()=>{fetched++;throw Error('no network in this test');};
 try{await assert.rejects(runHostedService({config:{},env:{BOK_PROVIDER:'private-inference',PI_API_KEY:KEY,PI_MODEL:MODEL,PI_SUMMARY_MODEL:SUMMARY,VENICE_WALLET_PRIVATE_KEY:'11'.repeat(32)}}),/Rolling hosted service/);}
 finally{globalThis.fetch=fetchBefore;}
 assert.equal(fetched,0);
});

test('selected PI provider talks only to Private Inference, never to Venice',async()=>{
 const pi=stubPi({responses:[{charge:90}]});
 const selected=selectBokProvider({BOK_PROVIDER:'private-inference',PI_API_KEY:KEY,PI_MODEL:MODEL,PI_SUMMARY_MODEL:SUMMARY,VENICE_WALLET_PRIVATE_KEY:'11'.repeat(32)},{fetchImpl:pi.fetchImpl});
 const p=selected.create().invocation({requestId:f(2)}),q=await p.quote(input(),bound(1500));await p.beforeDispatch(q,bound(1500));await p.execute(input(),q);p.close();
 assert(pi.calls.length>0);assert(pi.calls.every(c=>c.url.startsWith('https://privateinference.gg/')));
});

// The live hosted path: invocation-v1 accounting, the real agent loop and a real tool call.
function hostedFixture({responses,budget=2000000n}){
 const request={postId:f(1),requestId:f(2),target:f(3),pluginId:f(4),order:'1'};
 const current={...request,text:'@bok read the readme',usable:true,predecessorsClear:true,replied:false,mainVersion:1,localVersion:0};
 const row={state:2,sequence:0,invocation_hash:f(3),budget,available:0n,reserved:budget,charged:0n,refunded:0n,receipt:f(0),secondary_done:false};
 let saved={operations:{}};const ops=new Map(),events=[];
 const store={read:()=>saved,write:async next=>{saved=structuredClone(next);}};
 const board={readRequest:async()=>({...current}),pending:async()=>({requests:[{...request,threadId:f(9)}],nextCursor:null})};
 const escrow={identity:{network:'eip155-31337:aztec-1:public',escrow:f(5)},request:async()=>({canonical:true,request:{...row},anchor:{number:7,hash:f(77)}}),inspectOperation:async id=>ops.get(id)??{status:'absent'}};
 escrow.assertUsable=async()=>escrow.request(request.requestId);escrow.waitForOperation=async id=>escrow.inspectOperation(id);
 for(const method of ['settle','close_uncertain','reconcile','finish'])escrow[method]=async(...args)=>{
  const op=args.pop();events.push(method);assert(!ops.has(op.operationId),'No repeated mutator');
  if(method==='reconcile'){row.charged+=args[2];row.refunded+=row.reserved-args[2];row.reserved=0n;row.sequence++;row.receipt=args[3];row.state=4;}
  if(method==='close_uncertain'){row.state=3;}
  if(method==='finish'){row.refunded+=row.available;row.available=0n;row.state=4;}
  ops.set(op.operationId,{status:'succeeded',canonical:true,method,argsDigest:op.argsDigest});
 };
 escrow.finalize_reply=async(requestId,sequence,charge,receipt,pluginId,fields,length,mainVersion,localVersion,operation)=>{
  events.push('finalize_reply');
  row.charged+=charge;row.refunded+=row.available+row.reserved-charge;row.available=0n;row.reserved=0n;row.sequence++;row.receipt=receipt;row.state=4;row.secondary_done=true;current.replied=true;
  ops.set(operation.operationId,{status:'succeeded',canonical:true,method:'finalize_reply',argsDigest:operation.argsDigest});
 };
 const pi=stubPi({responses});
 const providerAdapter=privateInferenceMeteredProvider({client:client(pi),model:MODEL});
 const tools=[];
 const toolbox={open:async()=>({definitions:[{type:'function',function:{name:'read_file',description:'Read a file',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}}],
  call:async(name,args)=>{tools.push({name,args});events.push('tool');return {text:'synthetic readme contents'};},summary:text=>text,close:async()=>{}})};
 const args={request,board,escrow,store,accountingMode:'invocation-v1',claimReceipt:bokReceiptClaims({readJournals:async()=>[store.read()]}),
  runAgent:async({model,text})=>bokRunner({runner:createAgent({model,toolbox,instructions:'Help',maxTokens:1500})}).run({text,id:'fixture',postId:request.postId})};
 return {request,row,events,store,pi,tools,args,run:async()=>{const p=providerAdapter.invocation({requestId:request.requestId});try{return await runPrivateBokRequest({...args,provider:p});}finally{p.close();}}};
}
const toolCall={role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'read_file',arguments:JSON.stringify({path:'README.md'})}}]};

test('Bok through PI: model, tool call, tool result, model; each confirmed PI charge settles exactly once',async()=>{
 const x=hostedFixture({responses:[{message:toolCall,finishReason:'tool_calls',charge:90},{message:{role:'assistant',content:'The readme says hello.'},charge:60}]});
 assert.deepEqual(await x.run(),{status:'finished',replayed:false});
 // The tool really ran, with the model's arguments, between the two paid calls.
 assert.deepEqual(x.tools,[{name:'read_file',args:{path:'README.md'}}]);
 const [first,second]=x.pi.posts();assert.equal(x.pi.posts().length,2);
 assert.deepEqual(second.body.messages.slice(-2),[toolCall,{role:'tool',tool_call_id:'call_1',content:JSON.stringify({text:'synthetic readme contents'})}]);
 assert.deepEqual(second.body.messages.slice(0,first.body.messages.length),first.body.messages);
 assert.notEqual(first.headers['idempotency-key'],second.headers['idempotency-key']);
 assert.deepEqual(x.events,['tool','finalize_reply']);
 assert.equal(x.row.charged,150n);assert.equal(x.row.refunded,2000000n-150n);
 const calls=Object.values(x.store.read().privateBok.calls);assert.deepEqual(calls.map(c=>[c.billing.providerId,c.billing.charge]),[['req_synthetic00001','90'],['req_synthetic00002','60']]);
 // A second run of the finished request makes no paid call.
 await x.run();assert.equal(x.pi.posts().length,2);
});

test('Bok through PI: too little reserve stops before the network',async()=>{
 const x=hostedFixture({responses:[{charge:1}],budget:bound(16)-1n});
 await x.run().catch(()=>{});
 assert.equal(x.pi.posts().length,0);assert.equal(x.row.charged,0n);
});

test('Bok through PI: a pending charge fences the request, then reconciles once from the PI statement',async()=>{
 const x=hostedFixture({responses:[{message:toolCall,finishReason:'tool_calls',charge:90},{pending:true}]});
 await assert.rejects(x.run(),/unknown/);
 assert.equal(x.pi.posts().length,2);assert.deepEqual(x.tools.length,1);
 const saved=x.store.read(),c=saved.privateBok.calls[1];
 assert.equal(c.phase,'fenced');assert.equal(c.providerDiagnostic.category,'charge-pending');assert.equal(c.providerDiagnostic.requestId,'req_synthetic00002');
 // A rerun does not call PI again.
 await assert.rejects(x.run());assert.equal(x.pi.posts().length,2);
 // PI settles the charge; the operator builds the receipt from PI's own statement.
 const q={...c.quote,inputPrice:BigInt(c.quote.inputPrice),outputPrice:BigInt(c.quote.outputPrice),cachePrice:null,maximum:BigInt(c.quote.maximum)};
 const key=privateInferenceIdempotencyKey({requestId:x.request.requestId,inputDigest:c.inputDigest,modelId:q.modelId,maxTokens:q.maxTokens});
 assert.equal(key,c.providerDiagnostic.idempotencyKey);
 const row={id:'req_synthetic00002',session_id:'ses_synthetic',client_request_id:key,model:MODEL,provider:'synthetic',privacy:'zdr',tariff_version:'t2_synthetic',status:'charged',hold:1000,charged:70,input_tokens:300,output_tokens:40,max_tokens:1500,upstream_id:null,error:null,routing:null,created_at:1,finished_at:2,extras:null};
 const billing=privateInferenceBillingFromStatement({row,quote:q,idempotencyKey:key});
 const receipt={schemaVersion:1,binding:saved.hostedPrivateBok.binding,callId:1,inputDigest:c.inputDigest,evidenceSha256:'e'.repeat(64),billing};
 const reconcile=(value=receipt)=>reconcileHostedBilling({receipt:value,escrow:x.args.escrow,store:x.store,lease:{assertHeld:async()=>{}},claimReceipt:x.args.claimReceipt});
 // The first call's PI request cannot be accounted again for this one.
 const reused=privateInferenceBillingFromStatement({row:{...row,id:'req_synthetic00001'},quote:q,idempotencyKey:key});
 await assert.rejects(reconcile({...receipt,billing:reused}),/already accounted|another provider request id/);assert.equal(x.row.charged,0n);
 const result=await reconcile();
 assert.equal(result.status,'accounted-without-reply');assert.equal(x.row.charged,160n);assert.equal(x.row.refunded,2000000n-160n);
 // Recovering again is idempotent: same outcome, no new chain operation, nothing charged twice.
 const events=[...x.events];
 assert.equal((await reconcile()).status,'accounted-without-reply');assert.deepEqual(x.events,events);
 assert.equal(x.row.charged,160n);assert.equal(x.pi.posts().length,2);
});

test('Bok through PI: a charge above the reserve or a 402/429 never triggers another call or Venice',async()=>{
 for(const failing of [{charge:Number(bound(1500))+1},{status:402,body:{error:{code:'insufficient_funds'}},noId:true},{status:429,body:{error:{code:'upstream_error'}}},{throws:new TypeError('socket hang up')}]){
  const x=hostedFixture({responses:[failing,{charge:1},{charge:1}]});
  await assert.rejects(x.run(),/unknown/);
  assert.equal(x.pi.posts().length,1,JSON.stringify(failing));assert.equal(x.row.charged,0n);
  assert(x.pi.calls.every(c=>c.url.startsWith('https://privateinference.gg/')));
  await assert.rejects(x.run());assert.equal(x.pi.posts().length,1);
 }
});

// Review findings (Codex, verified against PI's source).
test('PI quote covers PI rounding each token kind up separately',async()=>{
 // Tiny rates: one combined rounding would quote 1 micro-dollar where PI can charge 2.
 const pi=stubPi();pi.catalogOverride={object:'list',tariff:'t',data:[{id:'synthetic/tiny',object:'model',context_length:4096,pricing:{standard:null,zdr:{input_usd_per_m:0.0001,output_usd_per_m:0.01,long_context:null,providers:['s'],dearer:[],images:false,extras:{}},private:null}}]};
 const q=await provider(pi,{model:'synthetic/tiny'}).quote(input({maxTokens:16}),1000000n);
 // PI: ceil(4096*0.0001) + ceil(16*0.01) = 1 + 1.
 assert(q.maximum>=2n,String(q.maximum));
});
test('PI quote bounds input by what Bok sends when the ZDR context may exceed the published one',async()=>{
 // The catalog publishes the standard offer's context; the ZDR route may accept more.
 const pi=stubPi();pi.catalogOverride={object:'list',tariff:'t',data:[{id:'synthetic/small',object:'model',context_length:4096,pricing:{standard:zdr(1,1),zdr:zdr(1,1),private:null}}]};
 const big=input({maxTokens:16,messages:[{role:'user',content:'x'.repeat(6000)}]});
 const q=await provider(pi,{model:'synthetic/small'}).quote(big,1000000n);
 assert(q.inputBound>=6000,String(q.inputBound));
});
test('PI write-off at zero is a final statement row',()=>{
 const quote={provider:'private-inference',modelId:MODEL,inputBound:200000,maxTokens:1500,inputPrice:1250000000n,outputPrice:4000000000n,cachePrice:null,maximum:bound(1500)};
 const key='bok-'+'d'.repeat(64),row={id:'req_synthetic00011',client_request_id:key,model:MODEL,privacy:'zdr',tariff_version:'t2_synthetic',status:'written_off',charged:0,input_tokens:null,output_tokens:null};
 assert.equal(privateInferenceBillingFromStatement({row,quote,idempotencyKey:key}).charge,'0');
 assert.throws(()=>privateInferenceBillingFromStatement({row:{...row,charged:3},quote,idempotencyKey:key}));
});
test('PI refusals that took no hold release the operator allocation; admission is serialized',async()=>{
 for(const refusal of [{status:402,body:{error:{code:'insufficient_funds'}},noId:true},{status:403,body:{error:{code:'key_limit_reached'}},noId:true},{status:409,body:{error:{code:'duplicate_request'}},noId:true}]){
  const pi=stubPi({available:Number(bound(1500)),responses:[refusal]}),p=provider(pi);
  const a=p.invocation({requestId:f(2)}),q=await a.quote(input(),bound(1500));await a.beforeDispatch(q,bound(1500));
  await assert.rejects(a.execute(input(),q));a.close();
  const b=p.invocation({requestId:f(3)}),qb=await b.quote(input(),bound(1500));await b.beforeDispatch(qb,bound(1500));b.close();
 }
 // A possibly charged call still keeps its maximum held.
 const pi=stubPi({available:Number(bound(1500)),responses:[{throws:new TypeError('lost')}]}),p=provider(pi);
 const a=p.invocation({requestId:f(2)}),q=await a.quote(input(),bound(1500));await a.beforeDispatch(q,bound(1500));await assert.rejects(a.execute(input(),q));a.close();
 const b=p.invocation({requestId:f(3)}),qb=await b.quote(input(),bound(1500));await assert.rejects(b.beforeDispatch(qb,bound(1500)),/credit/);
 // Two invocations admitted at once never share the same balance, even with repeated preflights.
 const two=stubPi({available:Number(bound(1500))*2-1}),pp=provider(two),x=pp.invocation({requestId:f(4)}),y=pp.invocation({requestId:f(5)});
 const qx=await x.quote(input(),bound(1500)),qy=await y.quote(input(),bound(1500));
 const results=await Promise.allSettled([x.beforeDispatch(qx,bound(1500)),x.beforeDispatch(qx,bound(1500)),y.beforeDispatch(qy,bound(1500))]);
 assert.equal(results.filter(r=>r.status==='rejected').length>=1,true);
 assert.equal([results[0],results[2]].filter(r=>r.status==='fulfilled').length,1);
});
test('a saved quote is never dispatched through another provider after a restart',async()=>{
 // PI quoted and saved the call, then PI preflight failed (no operator credit).
 const x=hostedFixture({responses:[]});
 const empty=stubPi({available:0}),piProvider=privateInferenceMeteredProvider({client:client(empty),model:MODEL}).invocation({requestId:x.request.requestId});
 await assert.rejects(runPrivateBokRequest({...x.args,provider:piProvider}));piProvider.close();
 const c=x.store.read().privateBok.calls[0];assert.equal(c.quote.provider,'private-inference');assert.equal(c.phase,'quoted');
 // Restarted with Venice (a port without providerKind): refused before the call is marked sent.
 let executed=0;const venice={quote:async()=>assert.fail('saved quote is reused'),beforeDispatch:async()=>{},execute:async()=>{executed++;},close(){}};
 await assert.rejects(runPrivateBokRequest({...x.args,provider:venice}),/another provider/);
 assert.equal(executed,0);assert.equal(x.store.read().privateBok.calls[0].phase,'quoted');
});
test('hosted reconciliation binds a PI receipt to the request id PI sent for that call',async()=>{
 const x=hostedFixture({responses:[{pending:true}]});await assert.rejects(x.run(),/unknown/);
 const saved=x.store.read(),c=saved.privateBok.calls[0];
 const q={...c.quote,inputPrice:BigInt(c.quote.inputPrice),outputPrice:BigInt(c.quote.outputPrice),cachePrice:null,maximum:BigInt(c.quote.maximum)};
 const key=c.providerDiagnostic.idempotencyKey;
 const row={id:'req_someone_else',client_request_id:key,model:MODEL,privacy:'zdr',tariff_version:'t',status:'charged',charged:5,input_tokens:1,output_tokens:1};
 const billing=privateInferenceBillingFromStatement({row,quote:q,idempotencyKey:key});
 const receipt={schemaVersion:1,binding:saved.hostedPrivateBok.binding,callId:0,inputDigest:c.inputDigest,evidenceSha256:'e'.repeat(64),billing};
 await assert.rejects(reconcileHostedBilling({receipt,escrow:x.args.escrow,store:x.store,lease:{assertHeld:async()=>{}},claimReceipt:x.args.claimReceipt}),/request id/);
 assert.equal(x.row.charged,0n);
});
test('PI startup check: key, ZDR offer for both models',async()=>{
 const env={BOK_PROVIDER:'private-inference',PI_API_KEY:KEY,PI_MODEL:MODEL,PI_SUMMARY_MODEL:SUMMARY};
 await selectBokProvider(env,{fetchImpl:stubPi().fetchImpl}).create().assertReady();
 await assert.rejects(selectBokProvider({...env,PI_MODEL:'synthetic/standard-only'},{fetchImpl:stubPi().fetchImpl}).create().assertReady(),/ZDR/);
 await assert.rejects(selectBokProvider({...env,PI_SUMMARY_MODEL:'synthetic/missing'},{fetchImpl:stubPi().fetchImpl}).create().assertReady(),/ZDR/);
 await assert.rejects(selectBokProvider({...env,PI_API_KEY:'pi_revoked_but_well_formed_key'},{fetchImpl:stubPi().fetchImpl}).create().assertReady(),/rejected/);
 assert.equal(stubPi().posts().length,0);
});

// Second review round (Codex, verified against PI's source).
test('local holds: released after any refusal PI gives before holding; kept after a 5xx without an id',async()=>{
 const held=async response=>{
  const pi=stubPi({available:Number(bound(1500)),responses:[response]}),p=provider(pi);
  const a=p.invocation({requestId:f(2)}),q=await a.quote(input(),bound(1500));await a.beforeDispatch(q,bound(1500));
  await assert.rejects(a.execute(input(),q));a.close();
  const b=p.invocation({requestId:f(3)}),qb=await b.quote(input(),bound(1500));
  return b.beforeDispatch(qb,bound(1500)).then(()=>false,()=>true);
 };
 for(const r of [{status:401,body:{error:{code:'key_expired'}},noId:true},{status:404,body:{error:{code:'model_not_available'}},noId:true},{status:503,body:{error:{code:'maintenance'}},noId:true}])
  assert.equal(await held(r),false,JSON.stringify(r));
 // PI marks the request pending and answers 502 upstream_unreachable without an id: it may still be charged.
 assert.equal(await held({status:502,body:{error:{code:'upstream_unreachable'}},noId:true}),true);
});
test('operator credit: PI-side holds of our own calls are not counted twice',async()=>{
 // 2 budgets fit the funded balance; one call of the first is in flight at PI (held there too).
 const pi=stubPi({available:0}),p=provider(pi);const budget=bound(1500);
 pi.session={session_id:'s',status:'open',funded:Number(budget)*2,held:5000,charged:0,available:Number(budget)*2-5000,expires_at:0};
 const a=p.invocation({requestId:f(2)}),b=p.invocation({requestId:f(3)});
 await a.beforeDispatch(await a.quote(input(),budget),budget);await b.beforeDispatch(await b.quote(input(),budget),budget);
 // A closing session refuses.
 const closing=stubPi();closing.session={session_id:'s',status:'closing',funded:Number(budget)*4,held:0,charged:0,available:Number(budget)*4,expires_at:0};
 const c=provider(closing).invocation({requestId:f(4)});await assert.rejects(c.beforeDispatch(await c.quote(input(),budget),budget),/credit|fund/i);
});
test('startup refuses a closing or empty PI session and a summary model that is not cheaper at every rate',async()=>{
 const env={BOK_PROVIDER:'private-inference',PI_API_KEY:KEY,PI_MODEL:MODEL,PI_SUMMARY_MODEL:SUMMARY};
 const closing=stubPi();closing.session={session_id:'s',status:'closing',funded:10,held:0,charged:0,available:10,expires_at:0};
 await assert.rejects(selectBokProvider(env,{fetchImpl:closing.fetchImpl}).create().assertReady(),/session/);
 const empty=stubPi({available:0});await assert.rejects(selectBokProvider(env,{fetchImpl:empty.fetchImpl}).create().assertReady(),/session/);
 // Cheaper at ordinary rates, dearer at long context: not cheaper.
 const pi=stubPi();const c=catalog();c.data.push({id:'synthetic/sneaky',object:'model',context_length:100000,pricing:{standard:null,zdr:zdr(0.1,0.4,{long_context:{min_prompt_tokens:1000,input_usd_per_m:10,output_usd_per_m:40,cached_input_usd_per_m:1,cache_write_usd_per_m:12.5}}),private:null}});pi.catalogOverride=c;
 await assert.rejects(selectBokProvider({...env,PI_SUMMARY_MODEL:'synthetic/sneaky'},{fetchImpl:pi.fetchImpl}).create().assertReady(),/cheaper/);
 await assert.rejects(provider(pi).quote(input({modelId:'synthetic/sneaky',cheaperThan:null,reasoningEffort:'none',maxTokens:1200}),2000000n),/cheaper/);
});
test('the idempotency key is scoped to the escrow and network, not only the request id',async()=>{
 const keyFor=async scope=>{const pi=stubPi({responses:[{charge:1}]}),p=provider(pi).invocation({requestId:f(2),...scope});
  const q=await p.quote(input(),bound(1500));await p.beforeDispatch(q,bound(1500));await p.execute(input(),q);p.close();return pi.posts()[0].headers['idempotency-key'];};
 const a=await keyFor({network:'eip155-1:aztec-1:public',escrow:f(5)}),b=await keyFor({network:'eip155-1:aztec-1:public',escrow:f(6)});
 assert.notEqual(a,b);
 assert.equal(a,privateInferenceIdempotencyKey({network:'eip155-1:aztec-1:public',escrow:f(5),requestId:f(2),inputDigest:sha(input()),modelId:MODEL,maxTokens:1500}));
});
test('a confirmed PI response that fails journal ownership keeps its PI request id for reconciliation',async()=>{
 const x=hostedFixture({responses:[{charge:90}]});
 x.args.claimReceipt=async()=>{throw Error('disk read failed');};
 await assert.rejects(x.run());
 const c=x.store.read().privateBok.calls[0];assert.equal(c.phase,'fenced');assert.equal(c.providerDiagnostic.requestId,'req_synthetic00001');
 assert.equal(x.pi.posts().length,1);
});
