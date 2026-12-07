import {privateInferenceClient} from './private-inference.mjs';
import {topUpPrivateInference,topUpWallet,authorizationUsedOnBase} from './private-inference-topup.mjs';

// The operator's Private Inference account from the shell, as venice-cli.mjs is for Venice.
const command=process.argv[2]??'status',env=process.env;
try{
 if(!['address','status','top-up'].includes(command))throw Error('Use address, status, or top-up [USD]');
 if(command==='address')console.log(topUpWallet(env.PI_WALLET_PRIVATE_KEY).address);
 if(command==='status'){
  const s=await privateInferenceClient({apiKey:env.PI_API_KEY}).session();
  console.log(JSON.stringify({status:s.status,availableUsd:s.available/1e6,heldUsd:s.held/1e6,chargedUsd:s.charged/1e6},null,2));
 }
 if(command==='top-up'){
  const maxUsd=Number(env.PI_MAX_TOP_UP_USD||5),usd=process.argv[3]===undefined?maxUsd:Number(process.argv[3]);
  console.log(JSON.stringify(await topUpPrivateInference({apiKey:env.PI_API_KEY,privateKey:env.PI_WALLET_PRIVATE_KEY,usd,maxUsd,
   journalPath:env.PI_TOP_UP_JOURNAL||'wallets/pi-top-up.json',authorizationUsed:a=>authorizationUsedOnBase(a,env.BASE_RPC_URL||undefined)}),null,2));
 }
}catch(error){console.error(error.message);process.exitCode=1;}
