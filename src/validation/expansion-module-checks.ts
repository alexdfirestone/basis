import { createHash } from 'node:crypto';
import type { AssetClass, Instrument, InstrumentModule } from '../core/types.js';
import { AssetCheckFailure, type AssetCheckOptions, type AssetCheckResult, assetCheckMethods } from './checks.js';

/** Callback-only oracle. Lifecycle admission is a separate saved-outcome gate. */
export function runExpansionModuleChecks(assetClass:AssetClass,module:InstrumentModule,options:AssetCheckOptions):AssetCheckResult {
  const instrument:Instrument={id:'oracle',name:'Independent callback fixture',assetClass,currency:'USD',
    ...(assetClass==='discount-debt'?{faceValue:'1000',issueDate:'2025-01-01',maturityDate:'2026-01-01'}:{}),
    ...(assetClass==='future'?{multiplier:'50',expiryDate:'2026-01-01'}:{})};
  const inputs:unknown[]=[],outputs:unknown[]=[];let checks=0;
  const check=(label:string,actual:unknown,expected:unknown)=>{
    checks++;outputs.push([label,actual]);
    if(actual!==expected)throw new AssetCheckFailure(label,{assetClass,seed:options.seed,caseIndex:checks,scenario:label,instruments:[instrument],events:[],prices:{oracle:'10'},asOf:'2025-06-01',expected,actual});
  };
  const rejects=(label:string,operation:()=>unknown)=>{let rejected=false;try{operation()}catch{rejected=true}check(label,rejected,true)};
  module.validate(instrument);
  module.validate({...instrument,unused:undefined} as Instrument);
  rejects('unsupported instrument terms',()=>module.validate({...instrument,couponRate:'0.05'}));
  for(const invalid of [{...instrument,id:''},{...instrument,id:undefined},{...instrument,currency:assetClass==='future'?'EUR':'ZZZ'},{...instrument,assetClass:'invalid'}])
    rejects('invalid instrument rejected',()=>module.validate(invalid as Instrument));
  if(assetClass==='discount-debt') {
    for(const change of [{faceValue:'0'},{issueDate:undefined},{maturityDate:undefined},{issueDate:'2026-01-01'},{accretionMethod:'invalid'}])
      rejects('invalid discount terms',()=>module.validate({...instrument,...change} as Instrument));
    module.validate({...instrument,accretionMethod:'STRAIGHT_LINE'});module.validate({...instrument,accretionMethod:'EFFECTIVE_INTEREST'});
  }
  if(assetClass==='future')for(const change of [{multiplier:'0'},{expiryDate:undefined}])rejects('invalid future terms',()=>module.validate({...instrument,...change}));
  let seed=options.seed>>>0;
  for(let index=0;index<options.cases;index++){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const q=BigInt(1+seed%10000),p=BigInt(1+(seed>>>8)%10000);
    const decimal=(n:bigint,scale:bigint)=>{const whole=n/scale,tail=(n%scale).toString().padStart(scale.toString().length-1,'0').replace(/0+$/,'');return whole.toString()+(tail?'.'+tail:'')};
    const quantity=decimal(q,100n),price=decimal(p,100n);
    inputs.push({quantity,price});
    if(assetClass==='future'){
      rejects('future principal requires lifecycle',()=>module.tradePrincipal(instrument,quantity,price));
      rejects('future mark requires settlement state',()=>module.marketValue(instrument,quantity,price,'2025-06-01'));
    }else{
      const expected=decimal(q*p*(assetClass==='discount-debt'?10n:1n),10000n);
      check('principal rational oracle',module.tradePrincipal(instrument,quantity,price),expected);
      check('market rational oracle',module.marketValue(instrument,quantity,price,'2025-06-01'),expected);
    }
    check('income is recognized by lifecycle',module.accruedInterest(instrument,quantity,'2025-06-01'),'0');
  }
  rejects('invalid accrual date',()=>module.accruedInterest(instrument,'1','invalid'));
  rejects('negative quantity',()=>module.accruedInterest(instrument,'-1','2025-06-01'));
  if(assetClass!=='future'){
    check('zero units',module.tradePrincipal(instrument,'0','5'),'0');
    check('zero price',module.tradePrincipal(instrument,'1','0'),'0');
    rejects('negative principal units',()=>module.tradePrincipal(instrument,'-1','1'));
    rejects('negative price',()=>module.tradePrincipal(instrument,'1','-1'));
    rejects('invalid valuation date',()=>module.marketValue(instrument,'1','1','invalid'));
  }
  const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
  return {assetClass,seed:options.seed,cases:options.cases,checks,scenarios:['independent callback arithmetic and rejection'],scenarioCounts:{callbacks:options.cases},
    methodCounts:Object.fromEntries(assetCheckMethods.map(m=>[m,0])) as AssetCheckResult['methodCounts'],reportRows:{},inputHash:hash(inputs),outputHash:hash(outputs),
    oracle:'Integer/rational callback values; independent saved lifecycle acceptance gate required separately.',limitations:['Callback evidence alone does not admit lifecycle accounting.']};
}
