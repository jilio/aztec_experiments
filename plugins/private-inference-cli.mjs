import {privateInferenceClient} from './private-inference.mjs';
import {topUpPrivateInference,topUpWallet,authorizationUsedOnBase} from './private-inference-topup.mjs';
import {topUpFromEthereum} from './private-inference-ethereum.mjs';
import {fileURLToPath} from 'node:url';

// The operator's Private Inference account from the shell, as venice-cli.mjs is for Venice.
const command=process.argv[2]??'status',env=process.env;
try{
 if(!['address','status','top-up','top-up-ethereum','bridge-aztec'].includes(command))throw Error('Use address, status, top-up [USD] (USDC on Base), top-up-ethereum [USD] (USDC on Ethereum) or bridge-aztec [USD] (USDC on Ethereum to the operator\'s Aztec account, for private sessions)');
 if(command==='address')console.log(topUpWallet(env.PI_WALLET_PRIVATE_KEY).address);
 if(command==='status'){
  const s=await privateInferenceClient({apiKey:env.PI_API_KEY}).session();
  console.log(JSON.stringify({status:s.status,availableUsd:s.available/1e6,heldUsd:s.held/1e6,chargedUsd:s.charged/1e6},null,2));
 }
 const maxUsd=Number(env.PI_MAX_TOP_UP_USD||5),usd=process.argv[3]===undefined?maxUsd:Number(process.argv[3]);
 if(command==='top-up'){
  console.log(JSON.stringify(await topUpPrivateInference({apiKey:env.PI_API_KEY,privateKey:env.PI_WALLET_PRIVATE_KEY,usd,maxUsd,
   journalPath:env.PI_TOP_UP_JOURNAL||fileURLToPath(new URL('../wallets/pi-top-up.json',import.meta.url)),authorizationUsed:a=>authorizationUsedOnBase(a,env.BASE_RPC_URL||undefined)}),null,2));
 }
 if(command==='bridge-aztec'){
  // Loaded here only: the Aztec SDK is heavy for the other commands.
  const {bridgeToAztec}=await import('./private-inference-bridge.mjs');
  console.log(JSON.stringify(await bridgeToAztec({privateKey:env.PI_WALLET_PRIVATE_KEY,operator:env.PI_VAULT_OPERATOR,usd,maxUsd,ticketsPath:env.PI_VAULT_BRIDGES,
   network:env.PI_BRIDGE_NETWORK||undefined,maxGasEth:env.PI_MAX_GAS_ETH||undefined,rpcUrl:env.ETHEREUM_RPC_URL||undefined,journalPath:env.PI_BRIDGE_JOURNAL||undefined,onStatus:text=>console.error(text)}),null,2));
 }
 if(command==='top-up-ethereum'){
  console.log(JSON.stringify(await topUpFromEthereum({apiKey:env.PI_API_KEY,privateKey:env.PI_WALLET_PRIVATE_KEY,usd,maxUsd,maxGasEth:env.PI_MAX_GAS_ETH||undefined,
   rpcUrl:env.ETHEREUM_RPC_URL||undefined,journalPath:env.PI_ETHEREUM_TOP_UP_JOURNAL||undefined,onStatus:text=>console.error(text)}),null,2));
 }
}catch(error){console.error(error.message);process.exitCode=1;}
