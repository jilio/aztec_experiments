import {getPrivateInferenceDiagnostic,PI_PROVIDER} from './private-inference.mjs';

/** Venice's version of a call prepared for Private Inference: the configured model
 * and summary model have stand-ins. A model the user named has none (null). */
export function veniceInputFor({model,summaryModel,fallbackModel,fallbackSummaryModel}){
 const main=id=>id===undefined||id===null||id===model;
 return input=>{
  if(input.modelId===summaryModel&&Object.hasOwn(input,'cheaperThan'))return main(input.cheaperThan)?{...input,modelId:fallbackSummaryModel,cheaperThan:fallbackModel}:null;
  return main(input.modelId)?{...input,modelId:fallbackModel}:null;
 };
}

// Reads (catalogue, balance) cost nothing, so any failure of one is safe to step over.
const unavailable=error=>error?.code==='MODEL_UNAVAILABLE'||getPrivateInferenceDiagnostic(error)!==null;

/** Private Inference first, Venice when PI cannot take a call. The rule is about
 * money: a call goes to Venice only if it was never sent to PI, or PI's answer or
 * statement proves it was not charged. Everything else stays with the existing
 * fence. One invocation switches at most once and does not switch back. */
export function bokFallback({primary,secondary,mapInput,onSwitch=()=>{}}){
 return {
  invocation(binding){
   const first=primary.invocation(binding);let second,switched=false,preflight;
   const mine=quote=>quote?.provider===PI_PROVIDER;
   const venice=()=>second??=secondary.invocation(binding);
   // PI's part ends here: its unused operator credit is free for other requests.
   const leave=()=>{if(!switched){switched=true;first.close();onSwitch();}};
   const veniceQuote=async(input,available)=>{
    const mapped=mapInput(input);if(!mapped||!await venice().canFitInput(mapped))return null;
    const quote=await venice().quote(mapped,available);
    leave();
    return quote;
   };
   return {
    // A saved quote is dispatched through the provider that made it.
    acceptsQuote:quote=>quote?.provider===undefined||mine(quote),
    async canFitInput(input){
     if(!switched)try{return await first.canFitInput(input);}catch(error){if(!unavailable(error))throw error;}
     const mapped=mapInput(input);return mapped?venice().canFitInput(mapped):false;
    },
    async quote(input,available){
     if(switched){const quote=await veniceQuote(input,available);if(!quote)throw Error('Fallback provider cannot take this call');return quote;}
     try{return await first.quote(input,available);}
     catch(error){
      if(!unavailable(error))throw error;
      const quote=await veniceQuote(input,available).catch(()=>null);if(!quote)throw error;return quote;
     }
    },
    async beforeDispatch(quote,available){
     if(!mine(quote)){leave();return venice().beforeDispatch(quote,available);}
     try{return await first.beforeDispatch(quote,available);}catch(error){preflight=error;throw error;}
    },
    /** A Venice quote for a call PI refused, or null when the call must stop. */
    async fallbackQuote(input,available,{error,dispatched,quote}){
     if(!mine(quote))return null;
     if(dispatched?!await first.provesUncharged(error):error!==preflight)return null;
     return veniceQuote(input,available).catch(()=>null);
    },
    execute(input,quote){return mine(quote)?first.execute(input,quote):venice().execute(mapInput(input),quote);},
    close(){try{first.close();}finally{second?.close();}},
   };
  },
 };
}
