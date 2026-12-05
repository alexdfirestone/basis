import {createHash} from 'node:crypto';
import type {Instrument,InstrumentModule} from '../core/types.js';
import {AssetCheckFailure,assetCheckMethods,type AssetCheckOptions,type AssetCheckResult} from './checks.js';
import type {SemanticMutation} from './mutations.js';
export function syntheticNote():Instrument {
 return {id:'NOTE',name:'Three independently confirmed observations',assetClass:'structured-note',currency:'USD',noteTerms:{
  profile:'WORST_OF_MEMORY_AUTOCALL_CASH_V1',issuerId:'RESEARCH',securityId:'SYNTHETIC-UNIT',sourceRef:'terms',valuationSource:'NOTE-VALUES',scheduleSourceRef:'confirmation',
  originalFace:'1000',issueDate:'2025-01-01',maturityDate:'2025-04-07',couponPerNote:'45.375',firstCallableIndex:2,
  underliers:[{id:'A',initial:'100',callLevel:'100',couponBarrier:'60',trigger:'60'},{id:'B',initial:'200',callLevel:'200',couponBarrier:'120',trigger:'120'},{id:'C',initial:'300',callLevel:'300',couponBarrier:'180',trigger:'180'}],
  periods:[{index:1,fixDate:'2025-02-03',payDate:'2025-02-07'},{index:2,fixDate:'2025-03-03',payDate:'2025-03-07'},{index:3,fixDate:'2025-04-03',payDate:'2025-04-07'}],
  callComparison:'ALL_STRICTLY_ABOVE_CALL',couponComparison:'ALL_AT_OR_ABOVE_COUPON',principalPolicy:'ANY_BELOW_TRIGGER_THEN_WORST_RELATIVE_RETURN',memoryPolicy:'CONDITIONAL_UNTIL_FIX',holderPolicy:'CONFIRMED_PRIOR_CLOSE_NO_FIX_DAY_TRANSFER_V1',cashPolicy:'HALF_EVEN_ACCOUNT_COMPONENT_CENTS_V1'}};
}
export function runNoteModuleChecks(module:InstrumentModule,options:AssetCheckOptions):AssetCheckResult{
 const i=syntheticNote(),asOf='2025-01-31',inputs:unknown[]=[],outputs:unknown[]=[];let checks=0;
 const equal=(label:string,actual:unknown,expected:unknown)=>{checks++;outputs.push([label,actual]);if(actual!==expected)throw new AssetCheckFailure(label,{assetClass:'structured-note',seed:options.seed,caseIndex:checks,scenario:label,instruments:[i],events:[],prices:{NOTE:'100'},asOf,actual,expected})};
 const rejects=(name:string,f:()=>unknown)=>{let rejected=false;try{f()}catch{rejected=true}equal(name,rejected,true)};
 module.validate(i);rejects('Reject different conditional coupon agreement',()=>module.validate({...i,noteTerms:{...i.noteTerms!,couponComparison:'GT'} as unknown as typeof i.noteTerms}));
 rejects('Reject foreign note currency',()=>module.validate({...i,currency:'EUR'}));
 for(let k=0;k<options.cases;k++){
  const q=BigInt((Math.abs(options.seed)%37+k*13)%999+1),pct=BigInt((Math.abs(options.seed)%17+k*91)%10000);
  const mark=String(pct/100n)+'.'+String(pct%100n).padStart(2,'0'),tenths=q*pct,expected=String(tenths/10n)+(tenths%10n?'.'+String(tenths%10n):'');
  inputs.push([q.toString(),mark,asOf]);equal('USD principal per original face',module.tradePrincipal(i,String(q),mark),expected);equal('supplied clean note valuation',module.marketValue(i,String(q),mark,asOf),expected);equal('conditional coupon has no fixed daily accrual',module.accruedInterest(i,String(q),asOf),'0');
 }
 rejects('fractional original note trade',()=>module.tradePrincipal(i,'1.1','100'));rejects('negative clean value',()=>module.marketValue(i,'2','-1',asOf));rejects('invalid accrual date',()=>module.accruedInterest(i,'0','not-a-date'));
 const hash=(a:unknown)=>createHash('sha256').update(JSON.stringify(a)).digest('hex');
 return {assetClass:'structured-note',...options,checks,scenarios:['whole note valuation'],scenarioCounts:{'whole note valuation':options.cases},methodCounts:Object.fromEntries(assetCheckMethods.map(x=>[x,0])) as AssetCheckResult['methodCounts'],reportRows:{},inputHash:hash(inputs),outputHash:hash(outputs),oracle:'Independent integer clean-value and zero conditional-accrual identities',limitations:['Stateful memory, holder entitlement and source evidence require the separate lifecycle corpus.']};
}

/** Note faults target its declared whole-unit, contingent-coupon contract. */
export function noteSemanticMutations(base:InstrumentModule):SemanticMutation[]{
 return [
  {id:'note-foreign-currency',target:'validate',description:'Foreign cash note admitted to USD profile',module:{...base,validate(i){if(i.currency!=='USD')return;base.validate(i)}}},
  {id:'note-payoff-policy-bypass',target:'validate',description:'Unconfirmed conditional coupon comparison accepted',module:{...base,validate(i){base.validate({...i,noteTerms:{...i.noteTerms!,couponComparison:'ALL_AT_OR_ABOVE_COUPON'}})}}},
  {id:'note-zero-principal',target:'tradePrincipal',description:'Paid note principal disappears',module:{...base,tradePrincipal(){return '0'}}},
  {id:'note-wrong-face',target:'tradePrincipal',description:'Original note face is replaced with 100',module:{...base,tradePrincipal(i,q,p){return base.tradePrincipal({...i,noteTerms:{...i.noteTerms!,originalFace:'100'}},q,p)}}},
  {id:'note-zero-mark',target:'marketValue',description:'Open note supplied value disappears',module:{...base,marketValue(){return '0'}}},
  {id:'note-phantom-accrual',target:'accruedInterest',description:'Conditional coupon is counted as daily accrued income',module:{...base,accruedInterest(){return '1'}}},
 ];
}
