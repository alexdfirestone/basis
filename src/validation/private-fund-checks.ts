import {createHash} from 'node:crypto';
import type {Instrument,InstrumentModule} from '../core/types.js';
import {AssetCheckFailure,assetCheckMethods,type AssetCheckResult,type AssetCheckOptions} from './checks.js';

export function privateFundChecks(module:InstrumentModule,options:AssetCheckOptions):AssetCheckResult {
  const inputs:unknown[]=[],outputs:boolean[]=[];
  for(let n=0;n<options.cases;n++){
    const asset:Instrument={id:'lp-'+n,name:'Registered LP interest',assetClass:'private-fund',currency:'USD',privateFundTerms:{
      profile:'REGISTERED_LP_INTEREST_USD_NOTICE_COMPONENTS_V1',recognition:'CONFIRMED_CAPITAL_CREDIT_AT_NOTICE_V1',valuation:'SUPPLIED_POST_NOTICE_LP_NAV_V1'}};
    for(const [label,accept,fn] of [
      ['registered USD LP',true,()=>module.validate(asset)],
      ['foreign LP policy',false,()=>module.validate({...asset,currency:'GBP'})],
      ['unrecognized LP profile',false,()=>module.validate({...asset,privateFundTerms:undefined})],
      ['LP trade cannot mint shares',false,()=>module.tradePrincipal(asset,'5','2')],
      ['LP value requires holder statement',false,()=>module.marketValue(asset,'5','2','2025-01-12')],
      ['LP coupon cannot be derived',false,()=>module.accruedInterest(asset,'5','2025-01-12')],
    ] as const){
      let accepted=true;try{fn();}catch{accepted=false;}
      inputs.push([asset,label]);outputs.push(accepted);
      if(accepted!==accept)throw new AssetCheckFailure(label,{assetClass:asset.assetClass,seed:options.seed,caseIndex:n,scenario:label,instruments:[asset],events:[],prices:{},asOf:'2025-01-12',expected:accept,actual:accepted});
    }
  }
  const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return {assetClass:'private-fund',seed:options.seed,cases:options.cases,checks:outputs.length,scenarios:['registered-interest callbacks'],scenarioCounts:{callbacks:options.cases},
    methodCounts:Object.fromEntries(assetCheckMethods.map(m=>[m,0])) as AssetCheckResult['methodCounts'],reportRows:{},inputHash:hash(inputs),outputHash:hash(outputs),
    oracle:'Registered USD LP callback restrictions',limitations:['Notice accounting and due amounts require separate stateful financial comparisons.']};
}
