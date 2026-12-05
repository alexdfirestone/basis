import {createHash} from 'node:crypto';
import type {AccountingEvent,Instrument,InstrumentModule} from '../core/types.js';
import {absBuckets,type AbsStatement} from '../instruments/abs-class.js';
import {AssetCheckFailure,assetCheckMethods,type AssetCheckOptions,type AssetCheckResult} from './checks.js';
import type {ExpansionFixture} from './expansion-fixtures.js';
import {evaluateExpansionFixture} from './expansion-checks.js';
import type {SemanticMutation} from './mutations.js';
const first='2024-01-24',record='2024-02-14',due='2024-02-15',p={periodId:'feb',recordDate:record,effectDate:due,dueDate:due};
const asset:Instrument={id:'A',name:'Synthetic ABS A note',currency:'USD',assetClass:'abs-class',absTerms:{profile:'DECLARED_USD_ABS_CLASS_V1',trustId:'Trust',classId:'A',
  originalIssueFace:'200',openingClassBalance:'200',openingDate:first,displayedFactorScale:1,accruedQuoteKey:'AI:A',periods:[p]}};
function event(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>):AccountingEvent {
  return {id,type,portfolioId:'P',...(type==='DEPOSIT'?{}:{instrumentId:'A'}),effectiveDate:date,recordedAt:date+'T16:00:00Z',...fields};
}
// All book values in this generator lie on the exact 1/400-dollar lattice. Format its integer numerator directly.
function exact400(value:number):string {
  const n=Math.abs(value)*25,d=String(n%10000).padStart(4,'0').replace(/0+$/,'');
  return (value<0?'-':'')+Math.floor(n/10000)+(d?'.'+d:'');
}
export function absFixtures(seed:number,cases:number):ExpansionFixture[]{
  let state=seed>>>0;const next=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state;};
  const fixtures:ExpansionFixture[]=[];
  for(let k=0;k<cases;k++){
    const a=50+next()%49,b=50+next()%49,end=151+2*(next()%10),ii=1+next()%8,principal=200-end;
    const amounts=[3,0,ii+7,0,0,principal,0,0,5],display=String(Math.round(end/20)/10);
    const statement:AbsStatement={trustId:'Trust',totalAvailableFunds:String(amounts.reduce((n,v)=>n+v,0)),dispositions:absBuckets.map((bucket,j)=>({ordinal:j+1,bucket,amount:String(amounts[j])})),
      classes:[{classId:'A',originalClassFace:'200',openingClassBalance:'200',closingClassBalance:String(end),classPrincipal:String(principal),classInterest:String(ii),displayedFactor:display,displayedFactorScale:1},
        {classId:'B',originalClassFace:'100',openingClassBalance:'100',closingClassBalance:'100',classPrincipal:'0',classInterest:'7',displayedFactor:'1',displayedFactorScale:1}]};
    for(const m of assetCheckMethods){
      const pooled=m==='POOLED_AVERAGE',firstLot=pooled||m==='FIFO'||m==='HIFO'&&a>=b||m==='LOFO'&&a<=b;
      const remainingUnits=(pooled?a+b:firstLot?2*b:2*a)*end,grossSale=end/2,cash=1000-a-b+principal+ii+grossSale-0.25;
      const buy=(id:string,price:number)=>event(id,'STRUCTURED_BUY',first,{quantity:'100',price:String(price),settlementAccrued:'0',confirmedCash:String(price)});
      const events=[event('contribute','DEPOSIT',first,{amount:'1000'}),buy('first',a),buy('second',b),event('r','STRUCTURED_REGISTER',record,{periodId:'feb',registeredQuantity:'200'}),
        event('notice','ABS_NOTICE',record,{periodId:'feb',statementId:'statement',evidenceHash:'c'.repeat(64),trustStatement:structuredClone(statement)}),
        event('effect','STRUCTURED_EFFECT',due,{periodId:'feb',noticeId:'notice',registerId:'r',confirmedPrincipal:String(principal),confirmedInterest:String(ii)}),
        event('paid','STRUCTURED_RECEIPT',due,{periodId:'feb',effectId:'effect',confirmedCash:String(principal+ii)}),
        event('sale','STRUCTURED_SELL',due,{quantity:'100',price:'100',settlementAccrued:'0',fee:'0.25',confirmedCash:String(grossSale-0.25),...(pooled?{}:{disposalMethod:m}),
          ...(m==='SPECIFIC'?{lotSelections:[{lotId:'second',quantity:'100'}]}:{})})];
      fixtures.push({id:'abs-class-'+seed+'-'+k+'-'+m,instruments:[structuredClone(asset)],prices:{A:'100','AI:A':'0'},events,options:pooled?{pooledAverageCostBooks:{P:['A']}}:{},asOf:due,
        expected:{accounting:{cash:String(cash),receivable:'0',payable:'0',accruedIncome:'0',fees:'0.25',income:String(ii),nav:String(cash+grossSale),marketValue:String(grossSale),costBasis:exact400(remainingUnits),
          realizedPnl:exact400((principal+grossSale-a-b)*400+remainingUnits),unrealizedPnl:exact400(grossSale*400-remainingUnits)},holdings:{A:'100'},lots:[{instrumentId:'A',lotId:firstLot?'second':'first',quantity:'100',cost:exact400(remainingUnits)}],disposals:1}});
    }
  }
  return fixtures;
}
export function absChecks(module:InstrumentModule,o:AssetCheckOptions):AssetCheckResult {
  const fixtures=absFixtures(o.seed,o.cases);let checks=0;const outputs:unknown[]=[];
  function check(label:string,fn:()=>unknown,expected:string){let actual;try{actual=fn();}catch{actual='THREW';}
    if(actual!==expected)throw new AssetCheckFailure(label,{assetClass:'abs-class',seed:o.seed,caseIndex:checks,scenario:label,instruments:[asset],events:[],prices:{A:'99','AI:A':'0'},asOf:first,expected,actual});
    checks++;outputs.push(actual);
  }
  check('reject foreign note',()=>module.validate({...asset,currency:'EUR'}),'THREW');check('generic settlement rejected',()=>module.tradePrincipal(asset,'5','99'),'THREW');
  check('state-free income rejected',()=>module.accruedInterest(asset,'5',first),'THREW');check('current face quote per hundred',()=>module.marketValue(asset,'5.8','97',first),'5.626');
  for(const f of fixtures){const v=evaluateExpansionFixture(f);checks+=v.checks;outputs.push(v.result);}
  const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
  return {assetClass:'abs-class',seed:o.seed,cases:o.cases,checks,scenarios:['declared trust cash and rounded factor, six voluntary disposal policies'],scenarioCounts:{heldClass:fixtures.length},
    methodCounts:Object.fromEntries(assetCheckMethods.map(m=>[m,o.cases])) as AssetCheckResult['methodCounts'],reportRows:{accounting:fixtures.length},inputHash:hash(fixtures),outputHash:hash(outputs),
    oracle:'Exact integer cash and 1/400-dollar basis from supplied class balances, class cash and zero-accrued transfers.',limitations:['Declared cash-paying USD ABS class, explicit fixed bucket profile only.']};
}
export function absMutations(base:InstrumentModule):SemanticMutation[]{return [
  {id:'abs-accept-foreign',description:'Silently permit a foreign ABS class',target:'validate',module:{...base,validate(){}}},
  {id:'abs-accept-unbound-trade',description:'Trade without authoritative class balances',target:'tradePrincipal',module:{...base,tradePrincipal(){return '1';}}},
  {id:'abs-infer-zero-accrued',description:'Infer a missing accrued mark',target:'accruedInterest',module:{...base,accruedInterest(){return '0';}}},
  {id:'abs-price-in-whole-face',description:'Use per-unit instead of per-hundred quote',target:'marketValue',module:{...base,marketValue(){return '562.6';}}}
];}
