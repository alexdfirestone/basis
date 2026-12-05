import { createHash } from 'node:crypto';
import type { AccountingEvent, Instrument, InstrumentModule } from '../core/types.js';
import { AssetCheckFailure, assetCheckMethods, type AssetCheckOptions, type AssetCheckResult } from './checks.js';
import { evaluateExpansionFixture } from './expansion-checks.js';
import type { ExpansionFixture } from './expansion-fixtures.js';
import type { SemanticMutation } from './mutations.js';

const date='2025-01-01';
const instrument:Instrument={id:'L',name:'USD fungible tranche',assetClass:'loan',currency:'USD',issueDate:date,maturityDate:'2026-01-01',
  loanTerms:{facilityKind:'REVOLVER',committedAmount:'200',dayCount:'ACT/360',rateKind:'FIXED',fixedRate:'0',commitmentFeeRate:'0',
    upfrontFeePolicy:'EXPLICIT_EARNED_AND_BASIS_DISCOUNT',undrawnValuation:'ZERO_UNDRAWN',recognition:'EXPLICIT_PERIOD_ACCRUAL',pikAvailability:'USES_REVOLVER_LIMIT'}};
function event(id:string,type:AccountingEvent['type'],payload:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T00:00:00Z',...(type==='DEPOSIT'?{}:{instrumentId:'L'}),...payload};
}
// All generated amounts are small integers or exact halves, hence exact in binary64.
export function loanFixtures(seed:number,cases:number):ExpansionFixture[] {
  let state=seed>>>0;
  const next=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state;};
  const fixtures:ExpansionFixture[]=[];
  for(let k=0;k<cases;k++){
    const a=51+next()%49,b=51+next()%49,mark=80+next()%41;
    for(const method of assetCheckMethods){
      const pool=method==='POOLED_AVERAGE',first=method==='FIFO'||pool||method==='HIFO'&&a>=b||method==='LOFO'&&a<=b;
      const taken=pool?(a+b)/2:first?a:b,remaining=a+b-taken,cash=1100-a-b;
      const draw=(id:string,net:number)=>event(id,'LOAN_DRAW',{quantity:'100',earnedFee:'0',discountFee:String(100-net),confirmedCash:String(net)});
      const events=[event('capital','DEPOSIT',{amount:'1000'}),event('opening','LOAN_OPEN'),draw('A',a),draw('B',b),
        event('return','LOAN_REPAY',{quantity:'100',confirmedCash:'100',...(pool?{}:{disposalMethod:method}),
          ...(method==='SPECIFIC'?{lotSelections:[{lotId:'B',quantity:'100'}]}:{})})];
      fixtures.push({id:'loan-'+seed+'-'+k+'-'+method,instruments:[structuredClone(instrument)],prices:{L:String(mark)},asOf:date,
        options:pool?{pooledAverageCostBooks:{P:['L']}}:{},events,expected:{
          accounting:{cash:String(cash),receivable:'0',payable:'0',accruedIncome:'0',fees:'0',income:'0',nav:String(cash+mark),
            marketValue:String(mark),costBasis:String(remaining),realizedPnl:String(100-taken),unrealizedPnl:String(mark-remaining)},
          holdings:{L:'100'},lots:[{instrumentId:'L',lotId:first?'B':'A',quantity:'100',cost:String(remaining)}],disposals:1}});
    }
  }
  return fixtures;
}
export function loanWorkoutFixtures(seed:number,cases:number):ExpansionFixture[] {
  return loanFixtures(seed,cases).map(original=>{
    const [capital,opening,drawA,drawB,repayment]=original.events;
    const a=Number(drawA.confirmedCash),b=Number(drawB.confirmedCash),loss=2,receipt=17,mark=Number(original.prices.L);
    const pooled=original.options?.pooledAverageCostBooks!==undefined,method=repayment.disposalMethod;
    const first=pooled||method==='FIFO'||method==='HIFO'&&a-loss>=b||method==='LOFO'&&a-loss<=b;
    const charged=pooled?(a+b-loss)/2:first?a-loss:b,remaining=a+b-loss-charged;
    const electedId=first?'A':'B',cash=1000-a-b+receipt;
    const asset={...structuredClone(instrument),creditTerms:{profile:'CONFIRMED_USD_LENDER_WORKOUT_V1' as const,
      impairmentPolicy:'DIRECT_CLEAN_BASIS_WRITE_DOWN' as const,retainedRightsValuation:'ZERO_UNTIL_CONFIRMED_RECOVERY' as const}};
    return {...original,id:'workout-'+original.id,instruments:[asset],events:[capital,opening,drawA,drawB,
      event('impair','LOAN_IMPAIR',{amount:String(loss),...(pooled?{}:{lotReductions:[{lotId:'A',amount:String(loss)}]})}),
      event('stop','LOAN_NONACCRUAL'),event('off','LOAN_CHARGE_OFF',{quantity:'100',rightElection:'RETAIN_RIGHT',
        ...(method?{disposalMethod:method}:{}),...(repayment.lotSelections?{lotSelections:repayment.lotSelections}:{})}),
      event('cash','LOAN_RECOVERY',{confirmedCash:String(receipt),rightItems:[{bucket:'PRINCIPAL',sourceEventId:'off',lotId:electedId,amount:String(receipt)}]})],
      expected:{accounting:{cash:String(cash),receivable:'0',payable:'0',accruedIncome:'0',fees:'0',income:'0',nav:String(cash+mark),
        marketValue:String(mark),costBasis:String(remaining),realizedPnl:String(receipt-loss-charged),unrealizedPnl:String(mark-remaining)},
        holdings:{L:'100'},lots:[{instrumentId:'L',lotId:first?'B':'A',quantity:'100',cost:String(remaining)}],disposals:1}};
  });
}
export function loanExchangeFixtures(seed:number,cases:number):ExpansionFixture[] {
  return loanFixtures(seed,cases).map(original=>{
    const [capital,opening,drawA,drawB,oldRepay]=original.events;
    const a=Number(drawA.confirmedCash),b=Number(drawB.confirmedCash);
    const old=3*(10+a%31),fair=3*(10+b%31),sale=fair+8;
    const pooled=original.options?.pooledAverageCostBooks!==undefined,policy=oldRepay.disposalMethod;
    const acquired=['older',JSON.stringify(['LOAN_EXCHANGE','exchange','L','A','S']),JSON.stringify(['LOAN_EXCHANGE','exchange','L','B','S'])];
    const index=pooled||policy==='FIFO'?0:policy==='LIFO'?2:policy==='SPECIFIC'?1:
      (policy==='HIFO'?old>=fair:old<=fair)?0:1;
    const poolCost=(old+2*fair)/3,cost=pooled?poolCost:index===0?old:fair;
    const cash=1000-a-b-old+6+sale,remaining=old+2*fair-cost;
    const source:Instrument={...instrument,creditTerms:{profile:'CONFIRMED_USD_LENDER_WORKOUT_V1',impairmentPolicy:'DIRECT_CLEAN_BASIS_WRITE_DOWN',retainedRightsValuation:'ZERO_UNTIL_CONFIRMED_RECOVERY'}};
    const trade=(name:string,type:'BUY'|'SELL',price:number,extra:Partial<AccountingEvent>={})=>event(name,type,{instrumentId:'S',quantity:'1',price:String(price),settlementDate:date,...extra});
    return {...original,id:'exchange-'+original.id,instruments:[source,{id:'S',assetClass:'equity',name:'Successor',currency:'USD'}],
      prices:{S:String(fair)},options:pooled?{pooledAverageCostBooks:{P:['S']}}:{},
      events:[capital,opening,drawA,drawB,trade('older','BUY',old),event('paid','SETTLE',{instrumentId:undefined,tradeId:'older'}),
        event('stop','LOAN_NONACCRUAL'),event('exchange','LOAN_EXCHANGE',{confirmedCash:'6',confirmedTotalFairValue:String(2*fair+6),
          residualElection:'KEEP_RIGHTS',cashAllocations:[{sourceLotId:'A',cashAmount:'3'},{sourceLotId:'B',cashAmount:'3'}],
          exchangeLegs:[{kind:'NATIVE_USD_EQUITY',targetInstrumentId:'S',quantity:'2',unitFairPrice:String(fair),fairValue:String(2*fair),
            allocations:['A','B'].map(sourceLotId=>({sourceLotId,quantity:'1',fairValue:String(fair)}))}]}),
        trade('sold','SELL',sale,{...(policy?{disposalMethod:policy}:{}),...(policy==='SPECIFIC'?{lotSelections:[{lotId:acquired[index],quantity:'1'}]}:{})}),
        event('saleReceipt','SETTLE',{instrumentId:undefined,tradeId:'sold'})],
      expected:{accounting:{cash:String(cash),receivable:'0',payable:'0',accruedIncome:'0',fees:'0',income:'0',nav:String(cash+2*fair),
        marketValue:String(2*fair),costBasis:String(remaining),realizedPnl:String(6+2*fair-a-b+sale-cost),unrealizedPnl:String(2*fair-remaining)},
        holdings:{S:'2'},lots:acquired.flatMap((lotId,n)=>n===index?[]:[{instrumentId:'S',lotId,quantity:'1',cost:String(pooled?poolCost:n===0?old:fair)}]),disposals:3}};
  });
}
export function loanChecks(module:InstrumentModule,options:AssetCheckOptions):AssetCheckResult {
  const fixtures=[...loanFixtures(options.seed,options.cases),...loanWorkoutFixtures(options.seed,options.cases),...loanExchangeFixtures(options.seed,options.cases)],outputs:unknown[]=[];let checks=0;
  function callback(label:string,fn:()=>unknown,expected:string|boolean) {
    let actual:unknown;
    try{actual=fn();}catch{actual='THREW';}
    if(actual!==expected)throw new AssetCheckFailure(label,{assetClass:'loan',seed:options.seed,caseIndex:checks,scenario:label,
      instruments:[instrument],events:[],prices:{L:'99.25'},asOf:date,expected,actual});
    checks++;outputs.push(actual);
  }
  callback('foreign USD book rejected',()=>module.validate({...instrument,currency:'EUR'}),'THREW');
  callback('cash trade rejected',()=>module.tradePrincipal(instrument,'5','99.25'),'THREW');
  callback('state-free accrual rejected',()=>module.accruedInterest(instrument,'5',date),'THREW');
  callback('clean per hundred',()=>module.marketValue(instrument,'5','99.25',date),'4.9625');
  for(const f of fixtures){const r=evaluateExpansionFixture(f);checks+=r.checks;outputs.push(r.result);}
  const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
  return {assetClass:'loan',seed:options.seed,cases:options.cases,checks,scenarios:['fungible principal repayment','confirmed impairment, charge-off and partial cash recovery','exchange consideration and native successor disposal'],
    scenarioCounts:{repayments:fixtures.length/3,workouts:fixtures.length/3,exchanges:fixtures.length/3},methodCounts:Object.fromEntries(assetCheckMethods.map(m=>[m,options.cases*3])) as AssetCheckResult['methodCounts'],
    reportRows:{accounting:fixtures.length},inputHash:hash(fixtures),outputHash:hash(outputs),oracle:'Exact integer/half-unit two-draw books against reported holdings, lots, basis, profit and cash.',
    limitations:['Performing USD fungible facilities in the named explicit fee policy; callback mutations exercise module entry points.']};
}
export function loanMutations(base:InstrumentModule):SemanticMutation[] {
  return [
    {id:'loan-admit-foreign',description:'Accept foreign currency',target:'validate',module:{...base,validate(){}}},
    {id:'loan-ordinary-buy',description:'Accept generic purchase',target:'tradePrincipal',module:{...base,tradePrincipal(){return '0';}}},
    {id:'loan-static-interest',description:'Compute interest without facility balance history',target:'accruedInterest',module:{...base,accruedInterest(){return '0';}}},
    {id:'loan-per-unit',description:'Quote loan per unit instead of per hundred face',target:'marketValue',module:{...base,marketValue(){return '496.25';}}},
  ];
}
