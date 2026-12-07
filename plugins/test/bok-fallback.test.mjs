// BOK_FALLBACK=venice: a call Private Inference provably did not charge goes to Venice; any other
// outcome stops as before. Both providers are in-process stubs: no key, no spending, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {privateInferenceClient,privateInferenceMeteredProvider} from '../private-inference.mjs';
import {veniceMeteredProvider} from '../venice-metered.mjs';
import {bokFallback,veniceInputFor} from '../bok-fallback.mjs';
import {selectBokProvider} from '../main.mjs';
import {runPrivateBokRequest} from '../escrow-service.mjs';
import {bokReceiptClaims} from '../private-bok-metering.mjs';
import {createAgent} from '../agent.mjs';
import {bokRunner} from '../bok.mjs';

const KEY='pi_synthetic_test_key_not_real',MODEL='synthetic/tool-model',SUMMARY='synthetic/summary-model',V='venice-main',VS='venice-summary';
const f=n=>'0x'+BigInt(n).toString(16).padStart(64,'0');
const rates=(input,output)=>({input_usd_per_m:input,output_usd_per_m:output,cached_input_usd_per_m:input/10,cache_write_usd_per_m:input,long_context:null});
const json=(body,status=200,headers={})=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json',...headers}});

function stubPi({responses=[],available=50000000,catalogue=200,session=200,statement='released'}={}){
 const posts=[],rows=new Map();let n=0;
 const fetchImpl=async(url,init={})=>{
  const u=new URL(url),headers=new Headers(init.headers);assert.equal(u.origin,'https://privateinference.gg');
  if(u.pathname==='/v1/models'){if(catalogue==='down')throw TypeError('fetch failed');return catalogue===200?json({data:[{id:MODEL,context_length:200000,pricing:{zdr:rates(0.5,2)}},{id:SUMMARY,context_length:100000,pricing:{zdr:rates(0.1,0.4)}}]}):json({},catalogue);}
  if(u.pathname==='/v1/session')return session===200?json({status:'open',funded:available,held:0,charged:0,available}):json({},session);
  if(u.pathname.startsWith('/v1/requests/')){if(statement==='down')throw TypeError('fetch failed');return json(rows.get(u.pathname.slice(13))??{},rows.has(u.pathname.slice(13))?200:404);}
  assert.equal(u.pathname,'/v1/chat/completions');
  const body=JSON.parse(init.body),next=responses.shift();posts.push(body);assert(next,'No synthetic PI response');
  if(next.throws)throw next.throws;
  const id='req_synthetic'+(++n),h=next.noId?{}:{'x-pi-request-id':id,'x-pi-model':body.model,'x-pi-privacy':'zdr','x-pi-tariff':'t1'};
  rows.set(id,{id,client_request_id:headers.get('idempotency-key'),model:body.model,privacy:'zdr',status:statement,charged:statement==='charged'?7:0});
  if(next.status)return json({error:{code:next.code}},next.status,h);
  return json({choices:[{message:next.message??{role:'assistant',content:'from PI'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:10},pi:{request_id:id,charged_micros:90,pending:false}},200,h);
 };
 return {fetchImpl,posts};
}
function stubVenice({balanceUsd=10,fail=false,context=100000}={}){
 const posts=[];
 const spec=(i,o)=>({availableContextTokens:context,maxCompletionTokens:8192,capabilities:{supportsFunctionCalling:true,supportsReasoning:false},pricing:{input:{usd:i},output:{usd:o}}});
 return {posts,balance:async()=>({canConsume:balanceUsd>0,balanceUsd}),json:async(path,options)=>{
  if(path==='/api/v1/models')return {data:[{id:V,model_spec:spec(1,3)},{id:VS,model_spec:spec(0.1,0.3)}]};
  posts.push(options.body);if(fail)throw Error('venice down');
  return {id:'venice-'+posts.length,choices:[{message:{role:'assistant',content:'from Venice'},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:10}};
 }};
}
const toVenice=veniceInputFor({model:MODEL,summaryModel:SUMMARY,fallbackModel:V,fallbackSummaryModel:VS});
const compose=(pi,venice)=>bokFallback({primary:privateInferenceMeteredProvider({client:privateInferenceClient({apiKey:KEY,fetchImpl:pi.fetchImpl}),model:MODEL}),
 secondary:veniceMeteredProvider({client:venice,model:V}),mapInput:toVenice});

function fixture({pi,venice,text='@bok hello'}){
 const budget=2000000n,request={postId:f(1),requestId:f(2),target:f(3),pluginId:f(4),order:'1'};
 const current={...request,text,usable:true,predecessorsClear:true,replied:false,mainVersion:1,localVersion:0};
 const row={state:2,sequence:0,invocation_hash:f(3),budget,available:0n,reserved:budget,charged:0n,refunded:0n,receipt:f(0),secondary_done:false};
 let saved={operations:{}};const ops=new Map(),events=[],phases=[];
 const store={read:()=>saved,write:async next=>{saved=structuredClone(next);const c=saved.privateBok?.calls?.[0];if(c)phases.push((c.quote.provider??'venice')+':'+c.phase);}};
 const board={readRequest:async()=>({...current}),pending:async()=>({requests:[{...request,threadId:f(9)}],nextCursor:null})};
 const escrow={identity:{network:'eip155-31337:aztec-1:public',escrow:f(5)},request:async()=>({canonical:true,request:{...row},anchor:{number:7,hash:f(77)}}),inspectOperation:async id=>ops.get(id)??{status:'absent'}};
 escrow.assertUsable=async()=>escrow.request();escrow.waitForOperation=async id=>escrow.inspectOperation(id);
 escrow.close_uncertain=async(...a)=>{const op=a.pop();events.push('close_uncertain');row.state=3;ops.set(op.operationId,{status:'succeeded',canonical:true,method:'close_uncertain',argsDigest:op.argsDigest});};
 for(const method of ['settle','reconcile','finish'])escrow[method]=async()=>{events.push(method);};
 escrow.finalize_reply=async(id,sequence,charge,receipt,...rest)=>{const op=rest.pop();events.push('finalize_reply');
  row.charged+=charge;row.refunded+=row.reserved-charge;row.reserved=0n;row.sequence++;row.receipt=receipt;row.state=4;row.secondary_done=true;current.replied=true;
  ops.set(op.operationId,{status:'succeeded',canonical:true,method:'finalize_reply',argsDigest:op.argsDigest});};
 const toolbox={open:async()=>({definitions:[{type:'function',function:{name:'read_file',parameters:{type:'object',properties:{}}}}],call:async()=>({text:'readme'}),summary:t=>t,close:async()=>{}})};
 const run=async(provider=compose(pi,venice))=>{const p=provider.invocation({requestId:request.requestId,network:escrow.identity.network,escrow:escrow.identity.escrow});
  try{return await runPrivateBokRequest({request,board,escrow,store,provider:p,accountingMode:'invocation-v1',claimReceipt:bokReceiptClaims({readJournals:async()=>[store.read()]}),
   runAgent:async({model,text:t})=>bokRunner({runner:createAgent({model,toolbox,instructions:'Help',maxTokens:1500})}).run({text:t,id:'fixture',postId:request.postId})});}finally{p.close();}};
 return {run,row,events,phases,board,current,calls:()=>Object.values(store.read().privateBok?.calls??{})};
}

test('while Private Inference answers, Venice is never called',async()=>{
 const pi=stubPi({responses:[{}]}),venice=stubVenice(),x=fixture({pi,venice});
 await x.run();assert.equal(pi.posts.length,1);assert.equal(venice.posts.length,0);assert.equal(x.row.charged,90n);assert.equal(x.calls()[0].fallback,undefined);
});

test('unreachable, out of operator credit or refused without a charge: Venice answers, the user pays once, Venice\'s price',async()=>{
 const cases={
  'catalogue unreachable':[{catalogue:'down'},0],'catalogue 503':[{catalogue:503},0],
  'no operator credit':[{available:0},0],'balance 503':[{session:503},0],
  '402':[{responses:[{status:402,code:'insufficient_funds',noId:true}]},1],
  'key limit':[{responses:[{status:403,code:'key_limit_reached',noId:true}]},1],
  'maintenance':[{responses:[{status:503,code:'maintenance',noId:true}]},1],
  // PI held the call, the supplier refused it, and PI's own statement says it was released at zero.
  'supplier overloaded':[{responses:[{status:429,code:'upstream_error'}]},1],
  'supplier unavailable':[{responses:[{status:503,code:'provider_unavailable'}]},1],
 };
 for(const [name,[options,posts]]of Object.entries(cases)){
  const pi=stubPi(options),venice=stubVenice(),x=fixture({pi,venice});
  assert.deepEqual(await x.run(),{status:'finished',replayed:false},name);
  assert.equal(pi.posts.length,posts,name);assert.equal(venice.posts.length,1,name);assert.equal(venice.posts[0].model,V,name);
  // 100 input at $1/M and 10 output at $3/M.
  assert.equal(x.row.charged,130n,name);assert.deepEqual(x.events,['finalize_reply'],name);
  const [call]=x.calls();assert.equal(call.quote.provider,undefined,name);assert.equal(call.billing.providerId,'venice-1',name);
 }
});

test('the refused call keeps its PI diagnostic, and the journal names Venice before Venice is called',async()=>{
 const pi=stubPi({responses:[{status:429,code:'upstream_error'}]}),venice=stubVenice(),x=fixture({pi,venice});await x.run();
 const [call]=x.calls();assert.equal(call.fallback.from,'private-inference');assert.equal(call.fallback.diagnostic.requestId,'req_synthetic1');assert.equal(call.fallback.diagnostic.httpStatus,429);
 const order=x.phases.filter((p,i)=>p!==x.phases[i-1]);
 assert.deepEqual(order.slice(0,4),['private-inference:quoted','private-inference:possibly-sent','venice:quoted','venice:possibly-sent']);
});

test('anything that may have been charged never goes to Venice',async()=>{
 const cases={
  'lost response':{responses:[{throws:TypeError('socket hang up')}]},'timeout':{responses:[{throws:new DOMException('x','TimeoutError')}]},
  'upstream unreachable, left pending':{responses:[{status:502,code:'upstream_unreachable',noId:true}]},
  'earlier call with the same key':{responses:[{status:409,code:'duplicate_request',noId:true}]},
  'statement says pending':{responses:[{status:503,code:'provider_unavailable'}],statement:'pending'},
  'statement says charged':{responses:[{status:429,code:'upstream_error'}],statement:'charged'},
  'statement unreadable':{responses:[{status:429,code:'upstream_error'}],statement:'down'},
  'bad request':{responses:[{status:400,code:'invalid_request',noId:true}]},
 };
 for(const [name,options]of Object.entries(cases)){
  const pi=stubPi(options),venice=stubVenice(),x=fixture({pi,venice});
  await assert.rejects(x.run(),/unknown/,name);assert.equal(venice.posts.length,0,name);assert.deepEqual(x.events,['close_uncertain'],name);assert.equal(x.row.charged,0n,name);
  await assert.rejects(x.run(),undefined,name);assert.equal(pi.posts.length,1,name);assert.equal(venice.posts.length,0,name);
 }
});

test('one switch per call: a failed Venice call stops, and nothing returns to PI',async()=>{
 const pi=stubPi({responses:[{status:429,code:'upstream_error'}]}),venice=stubVenice({fail:true}),x=fixture({pi,venice});
 await assert.rejects(x.run(),/unknown/);assert.equal(pi.posts.length,1);assert.equal(venice.posts.length,1);assert.deepEqual(x.events,['close_uncertain']);
});

test('the rest of the request stays on Venice after a switch; both charges settle in one sum',async()=>{
 const tool={role:'assistant',content:null,tool_calls:[{id:'call_1',type:'function',function:{name:'read_file',arguments:'{}'}}]};
 const pi=stubPi({responses:[{message:tool},{status:503,code:'provider_unavailable'}]}),venice=stubVenice(),x=fixture({pi,venice});
 await x.run();assert.equal(pi.posts.length,2);assert.equal(venice.posts.length,1);
 assert.deepEqual(venice.posts[0].messages.at(-1).role,'tool');assert.equal(x.row.charged,90n+130n);
});

test('a model the user named has no stand-in: no switch',async()=>{
 const pi=stubPi({available:0}),venice=stubVenice(),x=fixture({pi,venice,text:'@bok --model=synthetic/summary-model hi'});
 await assert.rejects(x.run(),/credit/);assert.equal(venice.posts.length,0);
 const named=input=>toVenice({messages:[],tools:[],maxTokens:10,...input});
 assert.equal(named({modelId:'other/model'}),null);assert.equal(named({modelId:SUMMARY,cheaperThan:'other/model'}),null);
 assert.equal(named({}).modelId,V);assert.equal(named({modelId:MODEL}).modelId,V);
 assert.deepEqual([named({modelId:SUMMARY,cheaperThan:null}).modelId,named({modelId:SUMMARY,cheaperThan:MODEL}).cheaperThan],[VS,V]);
});

test('Venice without credit, or too small for the prompt, is not a way out',async()=>{
 for(const options of [{balanceUsd:0},{context:100}]){
  const pi=stubPi({responses:[{status:429,code:'upstream_error'}]}),venice=stubVenice(options),x=fixture({pi,venice});
  await assert.rejects(x.run(),/unknown|funding/);assert.equal(pi.posts.length,1);assert.equal(venice.posts.length,0);assert.equal(x.row.charged,0n);
 }
});

test('a changed post stops the request; it is not a reason to switch',async()=>{
 const pi=stubPi({responses:[{}]}),venice=stubVenice(),x=fixture({pi,venice});let reads=0;
 const read=x.board.readRequest;x.board.readRequest=async()=>({...await read(),...(++reads>1?{usable:false}:{})});
 await assert.rejects(x.run(),/Invocation changed/);assert.equal(pi.posts.length,0);assert.equal(venice.posts.length,0);
});

test('a refused PI call leaves no operator credit held',async()=>{
 const pi=stubPi({available:1000000,responses:[{status:429,code:'upstream_error'},{}]}),p=compose(pi,stubVenice());
 const input={messages:[{role:'user',content:'hi'}],tools:[],maxTokens:1500},budget=900000n;
 const a=p.invocation({requestId:f(2)}),q=await a.quote(input,budget);await a.beforeDispatch(q,budget);
 const error=await a.execute(input,q).catch(e=>e);assert((await a.fallbackQuote(input,budget,{error,dispatched:true,quote:q}))?.modelId===V);
 // Released at the switch, not when the Venice work ends.
 const b=p.invocation({requestId:f(3)}),qb=await b.quote(input,budget);await b.beforeDispatch(qb,budget);b.close();a.close();
});

test('after a restart a request with a saved Venice quote stays on Venice',async()=>{
 const pi=stubPi(),p=compose(pi,stubVenice()),input={messages:[{role:'user',content:'hi'}],tools:[],maxTokens:1500};
 const before=compose(stubPi({catalogue:'down'}),stubVenice()).invocation({requestId:f(2)}),saved=await before.quote(input,900000n);before.close();
 const a=p.invocation({requestId:f(2)});assert(a.acceptsQuote(saved));await a.beforeDispatch(saved,900000n);await a.execute(input,saved);
 assert.equal((await a.quote(input,800000n)).modelId,V);a.close();assert.equal(pi.posts.length,0);
});

test('BOK_FALLBACK is off by default and needs a complete Venice configuration',async()=>{
 const env={BOK_PROVIDER:'private-inference',PI_API_KEY:KEY,PI_MODEL:MODEL,PI_SUMMARY_MODEL:SUMMARY};
 const venice={BOK_FALLBACK:'venice',VENICE_WALLET_PRIVATE_KEY:'11'.repeat(32),VENICE_MODEL:V,VENICE_SUMMARY_MODEL:VS};
 assert.equal(selectBokProvider(env).fallback,undefined);assert.equal(selectBokProvider({...env,...venice}).fallback,'venice');
 for(const missing of ['VENICE_WALLET_PRIVATE_KEY','VENICE_MODEL','VENICE_SUMMARY_MODEL'])assert.throws(()=>selectBokProvider({...env,...venice,[missing]:undefined}),new RegExp(missing));
 assert.throws(()=>selectBokProvider({...env,...venice,VENICE_AUTO_TOP_UP:'true'}),/separately/);
 assert.throws(()=>selectBokProvider({...env,BOK_FALLBACK:'openai'}),/BOK_FALLBACK/);
 assert.throws(()=>selectBokProvider({BOK_FALLBACK:'venice'}),/BOK_FALLBACK/);
 // With the fallback the service starts while PI is down, but not with a wrong PI key.
 const start=options=>selectBokProvider({...env,...venice},{fetchImpl:stubPi(options).fetchImpl}).create().assertReady();
 await start({catalogue:'down'});await start({session:503});await assert.rejects(start({session:401}),/rejected/);
 await assert.rejects(selectBokProvider(env,{fetchImpl:stubPi({catalogue:'down'}).fetchImpl}).create().assertReady());
});
