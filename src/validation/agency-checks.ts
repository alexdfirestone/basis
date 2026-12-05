import { createHash } from 'node:crypto';
import type { AccountingEvent,Instrument,InstrumentModule } from '../core/types.js';
import { AssetCheckFailure,assetCheckMethods,type AssetCheckOptions,type AssetCheckResult } from './checks.js';
import type { ExpansionFixture } from './expansion-fixtures.js';
import { evaluateExpansionFixture } from './expansion-checks.js';
import type { SemanticMutation } from './mutations.js';
const opening='2024-03-25',record='2024-03-31',payment='2024-04-25';
const i:Instrument={id:'M',name:'USD pass-through',assetClass:'agency-mbs',currency:'USD',structuredTerms:{profile:'AGENCY_MONTHLY_FACTOR_V1',originalIssueFace:'200',
  openingFactor:'1',openingDate:opening,annualCoupon:'0.12',lag:'55_DAY',accruedQuoteKey:'markAccrued',
  periods:[{periodId:'p',recordDate:record,effectDate:payment,dueDate:payment,startFactorMonth:'2024-03',endFactorMonth:'2024-04'}]}};
function event(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>):AccountingEvent {
  return {id,type,portfolioId:'P',...(type==='DEPOSIT'?{}:{instrumentId:'M'}),effectiveDate:date,recordedAt:date+'T16:00:00Z',...fields};
}
// Five-dollar price increments make every expected basis, cash and gain an exact integer or half-dollar.
export function agencyFixtures(seed:number,cases:number):ExpansionFixture[] {
  let state=seed>>>0;const next=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state;};
  const casesOut:ExpansionFixture[]=[];
  for(let k=0;k<cases;k++){
    const a=50+(next()%11)*5,b=50+(next()%11)*5;
    for(const m of assetCheckMethods){
      const pool=m==='POOLED_AVERAGE',first=pool||m==='FIFO'||m==='HIFO'&&a>=b||m==='LOFO'&&a<=b;
      const retired=(pool?(a+b)/2:first?a:b)*4/5,remaining=(a+b)*4/5-retired,cash=1122-a-b;
      const buy=(id:string,price:number)=>event(id,'STRUCTURED_BUY',opening,{quantity:'100',price:String(price),settlementAccrued:'0',confirmedCash:String(price)});
      const events=[event('cash','DEPOSIT',opening,{amount:'1000'}),buy('A',a),buy('B',b),
        event('r','STRUCTURED_REGISTER',record,{periodId:'p',registeredQuantity:'200'}),
        event('n','STRUCTURED_NOTICE',record,{periodId:'p',statementId:'April',evidenceHash:'f'.repeat(64),openingFactor:'1',endingFactor:'0.8',
          startFactorMonth:'2024-03',endFactorMonth:'2024-04',scheduledPrincipal:'10',prepaidPrincipal:'30',declaredInterest:'2'}),
        event('f','STRUCTURED_EFFECT',payment,{periodId:'p',noticeId:'n',registerId:'r',confirmedPrincipal:'40',confirmedInterest:'2'}),
        event('p','STRUCTURED_RECEIPT',payment,{periodId:'p',effectId:'f',confirmedCash:'42'}),
        event('sell','STRUCTURED_SELL',payment,{quantity:'100',price:'100',settlementAccrued:'0',confirmedCash:'80',...(pool?{}:{disposalMethod:m}),
          ...(m==='SPECIFIC'?{lotSelections:[{lotId:'B',quantity:'100'}]}:{})})];
      casesOut.push({id:'agency-'+seed+'-'+k+'-'+m,instruments:[structuredClone(i)],prices:{M:'100',markAccrued:'0'},asOf:payment,events,options:pool?{pooledAverageCostBooks:{P:['M']}}:{},
        expected:{accounting:{cash:String(cash),receivable:'0',payable:'0',accruedIncome:'0',fees:'0',income:'2',nav:String(cash+80),marketValue:'80',costBasis:String(remaining),
          realizedPnl:String(40-(a+b)/5+80-retired),unrealizedPnl:String(80-remaining)},holdings:{M:'100'},lots:[{instrumentId:'M',lotId:first?'B':'A',quantity:'100',cost:String(remaining)}],disposals:1}});
    }
  }
  return casesOut;
}
export function agencyChecks(module:InstrumentModule,o:AssetCheckOptions):AssetCheckResult {
  const fixtures=agencyFixtures(o.seed,o.cases);let checks=0;const outputs:unknown[]=[];
  function check(label:string,fn:()=>unknown,expected:string){let actual;try{actual=fn();}catch{actual='THREW';}
    if(actual!==expected)throw new AssetCheckFailure(label,{assetClass:'agency-mbs',seed:o.seed,caseIndex:checks,scenario:label,instruments:[i],events:[],prices:{M:'99',markAccrued:'0'},asOf:opening,expected,actual});
    checks++;outputs.push(actual);
  }
  check('reject unbound currency',()=>module.validate({...i,currency:'EUR'}),'THREW');
  check('reject incorrect generic trade',()=>module.tradePrincipal(i,'5','99'),'THREW');
  check('require supplied ex-claim accrued',()=>module.accruedInterest(i,'5',opening),'THREW');
  check('quote per one hundred current principal',()=>module.marketValue(i,'3.75','99',opening),'3.7125');
  for(const f of fixtures){const v=evaluateExpansionFixture(f);checks+=v.checks;outputs.push(v.result);}
  const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
  return {assetClass:'agency-mbs',seed:o.seed,cases:o.cases,checks,scenarios:['factor principal, earned coupon, confirmed payment and subsequent settled transfer'],
    scenarioCounts:{factorTransfers:fixtures.length},methodCounts:Object.fromEntries(assetCheckMethods.map(m=>[m,o.cases])) as AssetCheckResult['methodCounts'],
    reportRows:{accounting:fixtures.length},inputHash:hash(fixtures),outputHash:hash(outputs),oracle:'Exact small integer/half unit basis, cash and coupon through six voluntary selectors.',limitations:['Confirmed cash-only pool factor profile; zero-accrual transfers.']};
}
export function agencyMutations(base:InstrumentModule):SemanticMutation[]{return [
  {id:'agency-foreign-admission',description:'Accept a foreign agency security',target:'validate',module:{...base,validate(){}}},
  {id:'agency-invent-transfer',description:'Accept an unconfirmed generic purchase',target:'tradePrincipal',module:{...base,tradePrincipal(){return '1';}}},
  {id:'agency-assume-zero-accrual',description:'Silently infer missing accrued mark',target:'accruedInterest',module:{...base,accruedInterest(){return '0';}}},
  {id:'agency-original-face-mark',description:'Overstate per-hundred mark',target:'marketValue',module:{...base,marketValue(){return '371.25';}}}
];}
