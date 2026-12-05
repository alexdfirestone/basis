import {createHash} from 'node:crypto';
import type {AssetClass,Instrument,InstrumentModule,TermAssetClass} from '../core/types.js';
import {AssetCheckFailure,assetCheckMethods,type AssetCheckOptions,type AssetCheckResult} from './checks.js';
import type {SemanticMutation} from './mutations.js';

export function termModuleFixture(assetClass:TermAssetClass):Instrument {
  return {id:'term-oracle',name:'Independent term callback witness',assetClass,currency:'USD',
    ...(assetClass==='listed-option'?{}:{issueDate:'2025-01-01',maturityDate:'2025-01-31'}),
    ...(assetClass==='fx-forward'?{payCurrency:'USD',payAmount:'110',receiveCurrency:'EUR',receiveAmount:'100'}:{}),
    ...(assetClass==='floating-rate-note'?{faceValue:'1000',spread:'0.01',paymentDates:['2025-01-11','2025-01-31']}:{}),
    ...(assetClass==='listed-option'?{expiryDate:'2025-01-31',strike:'100',multiplier:'50',optionType:'CALL' as const}:{}),
    ...(assetClass==='repo'?{principal:'36500',fixedRate:'0.05',collateralInstrumentId:'E',collateralQuantity:'100',repoSide:'BORROW' as const}:{}),
    ...(assetClass==='swap'?{notional:'36500',fixedRate:'0.05',paymentDates:['2025-01-11','2025-01-31'],swapSide:'PAY_FIXED' as const}:{}),
  };
}

/** The callback gate never calls production money, valuation or reporting helpers
 * to calculate expectations. Stateful lifecycle admission is a separate gate. */
export function runTermModuleChecks(assetClass:AssetClass,module:InstrumentModule,options:AssetCheckOptions):AssetCheckResult {
  if(!['fx-forward','floating-rate-note','listed-option','repo','swap','otc-rate-option'].includes(assetClass))throw new Error('Unknown term callback scope');
  const rateOption=assetClass==='otc-rate-option';
  const instrument:Instrument=rateOption?{id:'rate-option',name:'Validation cash payer swaption',assetClass,currency:'USD',issueDate:'2025-01-01',maturityDate:'2025-01-31',otcTerms:{profile:'USD_EUROPEAN_SWAPTION_V1',optionStyle:'PAYER',strikeRate:'0.03',notional:'1000',premiumPerUnit:'10',expiryDate:'2025-01-30',paymentDate:'2025-01-31',settlementMode:'CASH_CONFIRMED'}}:termModuleFixture(assetClass as TermAssetClass);
  const inputs:unknown[]=[],outputs:unknown[]=[];let checks=0;
  const check=(label:string,actual:unknown,expected:unknown)=>{
    checks++;outputs.push([label,actual]);
    if(actual!==expected)throw new AssetCheckFailure(label,{assetClass,seed:options.seed,caseIndex:checks,scenario:label,instruments:[instrument],events:[],prices:{[instrument.id]:'10'},asOf:'2025-01-11',expected,actual});
  };
  const rejects=(label:string,fn:()=>unknown)=>{let rejected=false;try{fn()}catch{rejected=true}check(label,rejected,true)};
  const invalid=(changes:Record<string,unknown>,label='invalid financial terms')=>rejects(label,()=>module.validate({...instrument,...changes} as Instrument));
  module.validate(instrument);
  for(const fields of [{id:undefined},{id:''},{currency:'EUR'},{assetClass:'invalid'}])invalid(fields);
  invalid({couponRate:'0.1'},'unsupported coupon terms rejected');
  if(assetClass!=='listed-option'){
    for(const fields of [{issueDate:undefined},{maturityDate:undefined},{issueDate:'invalid'},{maturityDate:'invalid'},{issueDate:'2025-01-31'},{issueDate:'2025-02-01'}])invalid(fields);
  }
  if(assetClass==='floating-rate-note'||assetClass==='swap'){
    for(const paymentDates of [undefined,[],null,['invalid'],['2025-01-01','2025-01-31'],['2025-01-11','2025-01-11','2025-01-31'],['2025-01-11']])invalid({paymentDates});
  }
  if(assetClass==='fx-forward'){
    for(const fields of [{payCurrency:undefined},{payCurrency:'eur'},{receiveCurrency:'EURO'},{receiveCurrency:'USD'},{payAmount:'0'},{receiveAmount:'0'}])invalid(fields);
  }else if(assetClass==='floating-rate-note'){
    invalid({faceValue:'0'});invalid({spread:undefined});invalid({spread:'NaN'});
    module.validate({...instrument,spread:'-0.01'});
  }else if(assetClass==='listed-option'){
    for(const fields of [{expiryDate:undefined},{expiryDate:'invalid'},{multiplier:'0'},{strike:'0'},{optionType:'invalid'},{optionType:undefined}])invalid(fields);
    module.validate({...instrument,optionType:'PUT'});
  }else if(assetClass==='repo'){
    for(const fields of [{principal:'0'},{fixedRate:'-0.01'},{collateralQuantity:'0'},{collateralInstrumentId:undefined},{collateralInstrumentId:''},{repoSide:undefined},{repoSide:'invalid'}])invalid(fields);
    module.validate({...instrument,repoSide:'LEND',fixedRate:'0'});
  }else if(rateOption){
    invalid({otcTerms:undefined});invalid({otcTerms:{...instrument.otcTerms,premiumPerUnit:'-1'}});
  }else{
    for(const fields of [{notional:'0'},{fixedRate:undefined},{fixedRate:'NaN'},{swapSide:'invalid'},{swapSide:undefined}])invalid(fields);
    module.validate({...instrument,swapSide:'RECEIVE_FIXED',fixedRate:'-0.01'});
  }
  const text=(n:bigint,scale:bigint)=>{const negative=n<0n;if(negative)n=-n;const tail=(n%scale).toString().padStart(scale.toString().length-1,'0').replace(/0+$/,'');return (negative?'-':'')+(n/scale).toString()+(tail?'.'+tail:'')};
  let seed=options.seed>>>0;
  for(let index=0;index<options.cases;index++){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const q=BigInt(1+seed%1000),p=BigInt(1+(seed>>>8)%10000);
    inputs.push({q:q.toString(),p:p.toString()});
    rejects('ordinary trade principal is not a contract opening',()=>module.tradePrincipal(instrument,'1','10'));
    if(assetClass==='floating-rate-note'){
      check('FRN independent quote scale',module.marketValue(instrument,text(q,100n),text(p,100n),'2025-01-11'),text(q*p*10n,10000n));
      rejects('FRN accrual requires period fixing',()=>module.accruedInterest(instrument,'1','2025-01-11'));
    }else if(rateOption){
      check('signed OTC option value',module.marketValue(instrument,(-q).toString(),text(p,100n),'2025-01-11'),text(-q*p,100n));
      check('OTC option has no coupon accrual',module.accruedInterest(instrument,q.toString(),'2025-01-11'),'0');
    }else if(assetClass==='listed-option'){
      check('option independent multiplier',module.marketValue(instrument,q.toString(),text(p,100n),'2025-01-11'),text(q*p*50n,100n));
      check('option has no coupon accrual',module.accruedInterest(instrument,q.toString(),'2025-01-11'),'0');
    }else if(assetClass==='repo'){
      check('borrowed repo principal is a liability',module.marketValue(instrument,'1','0','2025-01-11'),'-36500');
      check('reverse repo principal is an asset',module.marketValue({...instrument,repoSide:'LEND'},'1','0','2025-01-11'),'36500');
      check('ACT/365 borrowed repo interest is payable',module.accruedInterest(instrument,'1','2025-01-11'),'-50');
      check('ACT/365 lent repo interest is receivable',module.accruedInterest({...instrument,repoSide:'LEND'},'1','2025-01-11'),'50');
    }else{
      check('signed deal mark is retained',module.marketValue(instrument,'1',text(-p,100n),'2025-01-11'),text(-p,100n));
      check('positive deal mark is retained',module.marketValue(instrument,'1',text(p,100n),'2025-01-11'),text(p,100n));
      if(assetClass==='swap')rejects('swap accrual requires period fixing',()=>module.accruedInterest(instrument,'1','2025-01-11'));
      else check('forward has no coupon accrual',module.accruedInterest(instrument,'1','2025-01-11'),'0');
    }
  }
  rejects('invalid valuation date',()=>module.marketValue(instrument,'1','10','invalid'));
  if(!rateOption)rejects('negative contract quantity',()=>module.marketValue(instrument,'-1','10','2025-01-11'));
  check('closed position value is zero',module.marketValue(instrument,'0','10','2025-01-11'),'0');
  if(assetClass==='fx-forward'||assetClass==='swap'||assetClass==='repo')rejects('fractional deals not admitted',()=>module.marketValue(instrument,'0.5','10','2025-01-11'));
  if(rateOption||assetClass==='fx-forward'||assetClass==='swap')rejects('nonfinite signed PV',()=>module.marketValue(instrument,'1','NaN','2025-01-11'));
  if(assetClass==='floating-rate-note'||assetClass==='listed-option'){
    check('zero quoted price',module.marketValue(instrument,'1','0','2025-01-11'),'0');
    rejects('negative security quote',()=>module.marketValue(instrument,'1','-1','2025-01-11'));
  }
  if(assetClass==='listed-option')rejects('fractional option contracts rejected',()=>module.marketValue(instrument,'0.5','1','2025-01-11'));
  if(assetClass==='fx-forward'||assetClass==='listed-option'){
    rejects('invalid zero-accrual date',()=>module.accruedInterest(instrument,'1','invalid'));
    rejects('negative zero-accrual quantity',()=>module.accruedInterest(instrument,'-1','2025-01-11'));
  }
  if(assetClass==='repo'){
    check('issue-day repo accrual',module.accruedInterest(instrument,'1','2025-01-01'),'0');
    check('maturity repo accrual',module.accruedInterest(instrument,'1','2025-01-31'),'-150');
    check('closed repo accrual',module.accruedInterest(instrument,'0','2025-01-11'),'0');
    rejects('repo overdue requires settlement',()=>module.accruedInterest(instrument,'1','2025-02-01'));
    rejects('repo period cannot start in future',()=>module.accruedInterest(instrument,'1','2024-12-31'));
    rejects('invalid repo accrual date',()=>module.accruedInterest(instrument,'1','invalid'));
    rejects('invalid repo accrual start',()=>module.accruedInterest({...instrument,issueDate:'invalid'},'1','2025-01-11'));
    rejects('fractional repo accrual rejected',()=>module.accruedInterest(instrument,'0.5','2025-01-11'));
  }
  const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
  return {assetClass,seed:options.seed,cases:options.cases,checks,scenarios:['independent term callbacks'],scenarioCounts:{callbacks:options.cases},methodCounts:Object.fromEntries(assetCheckMethods.map(m=>[m,0])) as AssetCheckResult['methodCounts'],reportRows:{},inputHash:hash(inputs),outputHash:hash(outputs),oracle:'Literal and BigInt rational independent callback expectations.',limitations:['Does not replace independent stateful lifecycle and mixed-book outcome checks.']};
}

export function termSemanticMutations(base:InstrumentModule):SemanticMutation[] {
  const fixing=base.assetClass==='floating-rate-note'||base.assetClass==='swap';
  return [
    {id:'term-foreign-book',target:'validate',description:'Foreign book currency incorrectly admitted',module:{...base,validate(i){if(i.currency!=='USD')return;base.validate(i)}}},
    {id:'term-cash-trade',target:'tradePrincipal',description:'Ordinary cash trade bypasses required contract opening',module:{...base,tradePrincipal(){return '0'}}},
    {id:'term-zero-mark',target:'marketValue',description:'Open contract value is lost',module:{...base,marketValue(){return '0'}}},
    {id:fixing?'term-fixing-bypass':base.assetClass==='repo'?'term-missing-finance-cost':'term-phantom-income',target:'accruedInterest',description:fixing?'Accrual is accepted without a period fixing':base.assetClass==='repo'?'Financing interest disappears':'Zero-coupon contract has phantom income',module:{...base,accruedInterest(){return fixing||base.assetClass==='repo'?'0':'1'}}},
  ];
}
