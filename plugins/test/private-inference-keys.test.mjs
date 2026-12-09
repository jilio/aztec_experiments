// Keys of operator-owned private sessions (pi-vault, in Private Inference's repository, writes the
// file): Bok takes the first working one and moves to the next when PI refuses one before holding
// anything. Every network call goes to an in-process stub: no key, no spending, no external service.
import test from 'node:test';
import assert from 'node:assert/strict';
import {privateInferenceKeyFile,rotatingPrivateInferenceClient,getPrivateInferenceDiagnostic} from '../private-inference.mjs';
import {selectBokProvider} from '../main.mjs';

const NOW=1_800_000_000_000;
const A='pi_session_key_a_synthetic_0001',B='pi_session_key_b_synthetic_0002';
const entry=(id,apiKey,minutes=200)=>({id,apiKey,expiresAt:Math.floor(NOW/1000)+minutes*60,leftMicros:5_000_000});

/** The keys file and its .retired companion, in memory. */
function files(keys){
 const store={'/k.json':JSON.stringify({updatedAt:0,keys}),'/k.json.retired':''};
 return {store,read:p=>{if(!(p in store))throw Error('ENOENT');return store[p];},append:(p,t)=>{store[p]=(store[p]??'')+t;}};
}
const keyFile=(fs,extra={})=>privateInferenceKeyFile({file:'/k.json',now:()=>NOW,read:fs.read,append:fs.append,...extra});

/** A PI where each key has its own session: `refuse` makes a key's chat refused before any hold. */
function stubPi({sessions,refuse={}}){
 const calls=[];
 const json=(body,status=200,headers={})=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json',...headers}});
 const fetchImpl=async(url,init={})=>{
  const u=new URL(url),auth=new Headers(init.headers).get('authorization')?.slice(7);
  calls.push({path:u.pathname,key:auth});
  const s=sessions[auth];if(!s)return json({error:{code:'unauthorized'}},401);
  if(u.pathname==='/v1/session')return json(s);
  if(u.pathname==='/v1/chat/completions'){
   if(refuse[auth])return json({error:{code:refuse[auth]}},refuse[auth]==='session_ended'?409:403);
   const h={'x-pi-request-id':'req_'+auth.slice(-4),'x-pi-model':'m','x-pi-privacy':'zdr','x-pi-tariff':'t'};
   return json({choices:[{message:{role:'assistant',content:'ok'}}],usage:{prompt_tokens:1,completion_tokens:1},pi:{request_id:'req_'+auth.slice(-4),charged_micros:5,pending:false}},200,h);
  }
  return json({error:{code:'not_found'}},404);
 };
 return {fetchImpl,calls};
}
const open=available=>({session_id:'s',status:'open',funded:5_000_000,held:0,charged:5_000_000-available,available,expires_at:0});
const send=client=>client.complete({model:'m',messages:[]},{idempotencyKey:'bok-'+'0'.repeat(64),privacy:'zdr'});

test('the first key not given back and not near its end is the one used',()=>{
 const fs=files([entry('near',A,20),entry('a',A),entry('b',B)]);
 assert.equal(keyFile(fs).current().id,'a');
 const k=keyFile(fs);k.retire('a');k.retire('a');
 assert.equal(k.current().id,'b');
 // Given back once, as a line pi-vault reads.
 assert.equal(fs.store['/k.json.retired'],'{"id":"a"}\n');
 // A file that is missing, unreadable or holds no well-formed key gives none.
 for(const text of [undefined,'nope',JSON.stringify({keys:[{id:'x',apiKey:'secret',expiresAt:0}]})]){
  const f=files([]);if(text===undefined)delete f.store['/k.json'];else f.store['/k.json']=text;
  assert.equal(keyFile(f).current(),null);
 }
});

test('a key PI refuses before any hold is given back and the call goes out once more on the next key',async()=>{
 for(const code of ['key_limit_reached','session_ended']){
  const fs=files([entry('a',A),entry('b',B)]),pi=stubPi({sessions:{[A]:open(5),[B]:open(4_000_000)},refuse:{[A]:code}});
  const reply=await send(rotatingPrivateInferenceClient({keys:keyFile(fs),fetchImpl:pi.fetchImpl}));
  assert.equal(reply.status,200);
  assert.deepEqual(pi.calls.map(c=>c.key),[A,B]);
  assert.equal(fs.store['/k.json.retired'],'{"id":"a"}\n');
 }
});

test('a refusal that is not about the key, or one PI held, is returned as it is, on the same key',async()=>{
 const fs=files([entry('a',A),entry('b',B)]),pi=stubPi({sessions:{[A]:open(5),[B]:open(5)},refuse:{[A]:'unbounded_cost'}});
 const reply=await send(rotatingPrivateInferenceClient({keys:keyFile(fs),fetchImpl:pi.fetchImpl}));
 assert.equal(reply.status,403);
 assert.deepEqual(pi.calls.map(c=>c.key),[A]);
 assert.equal(fs.store['/k.json.retired'],'');
});

test('the balance is read on the first key with enough left; with none left PI is not called',async()=>{
 const fs=files([entry('a',A),entry('b',B)]),pi=stubPi({sessions:{[A]:open(100_000),[B]:open(3_000_000)}});
 const client=rotatingPrivateInferenceClient({keys:keyFile(fs),fetchImpl:pi.fetchImpl,minAvailableMicros:500_000});
 assert.equal((await client.session()).available,3_000_000);
 assert.equal(fs.store['/k.json.retired'],'{"id":"a"}\n');

 const empty=rotatingPrivateInferenceClient({keys:keyFile(files([])),fetchImpl:pi.fetchImpl});
 const before=pi.calls.length;
 const error=await empty.session().then(()=>null,e=>e);
 assert.equal(getPrivateInferenceDiagnostic(error)?.httpStatus,402);
 const reply=await send(empty);
 assert.equal(reply.status,402);
 assert.equal(reply.headers.requestId,null);
 assert.equal(pi.calls.length,before);
});

test('Bok takes PI_API_KEYS_FILE in place of PI_API_KEY, never both',()=>{
 const env={BOK_PROVIDER:'private-inference',PI_MODEL:'synthetic/tool-model',PI_SUMMARY_MODEL:'synthetic/summary-model'};
 assert.equal(selectBokProvider({...env,PI_API_KEYS_FILE:'/k.json'}).kind,'private-inference');
 assert.throws(()=>selectBokProvider({...env,PI_API_KEYS_FILE:'/k.json',PI_API_KEY:A}),/PI_API_KEY or PI_API_KEYS_FILE/);
 assert.throws(()=>selectBokProvider(env),/PI_API_KEY/);
});

test('a key given back stays given back after a restart, before pi-vault rewrites the file',()=>{
 const fs=files([entry('a',A),entry('b',B)]);
 keyFile(fs).retire('a');
 assert.equal(keyFile(fs).current().id,'b');
});

test('a key is judged by what its session has not been charged, not by what calls in flight hold',async()=>{
 const fs=files([entry('a',A),entry('b',B)]);
 const busy={session_id:'s',status:'open',funded:5_000_000,held:4_900_000,charged:0,available:100_000,expires_at:0};
 const pi=stubPi({sessions:{[A]:busy,[B]:open(3_000_000)}});
 const client=rotatingPrivateInferenceClient({keys:keyFile(fs),fetchImpl:pi.fetchImpl,minAvailableMicros:500_000});
 assert.equal((await client.session()).held,4_900_000);
 assert.equal(fs.store['/k.json.retired'],'');
});
