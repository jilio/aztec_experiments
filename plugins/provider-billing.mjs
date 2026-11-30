import {validateVeniceBilling} from './venice-metered.mjs';
import {validatePrivateInferenceBilling,PI_PROVIDER} from './private-inference.mjs';

/** Provider-neutral billing validation. The journaled quote names its provider:
 * a Private Inference quote accepts only Private Inference billing, and a quote
 * without a provider (every existing Venice journal) keeps exactly the Venice
 * token-price validation it always had. */
export function validateProviderBilling(value,quote){
 if(quote?.provider===undefined)return validateVeniceBilling(value,quote);
 if(quote.provider===PI_PROVIDER)return validatePrivateInferenceBilling(value,quote);
 throw Error('Unsupported provider quote');
}
