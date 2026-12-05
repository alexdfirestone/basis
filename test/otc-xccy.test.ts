import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import { D } from '../src/core/money.js';
import type { AccountingEvent,Instrument } from '../src/core/types.js';
import type { XccyTerms } from '../src/core/otc-types.js';
import { reportBundle } from '../src/reports/bundle.js';
const d0='2025-11-01',d1='2025-11-11',p1='2025-11-13',d2='2025-11-21',p2='2025-11-23';
const t:XccyTerms={profile:'USD_FUNCTIONAL_FIXED_FIXED_XCCY_V1',foreignCurrency:'EUR',usdNotional:'1000',initialForeignNotional:'800',usdFixedRate:'0.036',foreignFixedRate:'0.036',
  fixedDayCount:'ACT/360',periods:[{start:d0,end:d1,paymentDate:p1},{start:d1,end:d2,paymentDate:p2}],principalResetDates:[d1],settlementPolicy:'GROSS_PER_CURRENCY_PREFUNDED'};
const i:Instrument={id:'X',assetClass:'swap',name:'Fixed fixed',currency:'USD',issueDate:d0,maturityDate:p2,otcTerms:t};
const identity={instrumentId:'X',otcLotId:'x'},fx={...identity,fixingSourceId:'source'};
function ev(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent{return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields}}
const open=ev('x','OTC_OPEN',d0,{instrumentId:'X',side:'LONG',quantity:'1'});
const first=ev('i','XCCY_EXCHANGE',d0,{...fx,phase:'INITIAL',usdAmount:'1000',foreignAmount:'800',fxRate:'1.25'});
const coupon=ev('r1','XCCY_COUPON_RESET',d1,{...fx,periodEnd:d1,fxRate:'1'});
const reset=ev('mtm','XCCY_NOTIONAL_RESET',d1,{...fx,newForeignNotional:'1000',fxRate:'1'});
const pay=ev('p1','XCCY_PAYMENT',p1,{...fx,obligationId:JSON.stringify(['x','r1','XCCY']),usdAmount:'1',foreignAmount:'0.8',fxRate:'1.05'});
const cp2=ev('r2','XCCY_COUPON_RESET',d2,{...fx,periodEnd:d2,fxRate:'1.1'});
const final=ev('final','XCCY_EXCHANGE',d2,{...fx,phase:'FINAL',usdAmount:'1000',foreignAmount:'1000',fxRate:'1.1'});
const last=ev('p2','XCCY_PAYMENT',p2,{...fx,obligationId:JSON.stringify(['x','r2','XCCY']),usdAmount:'1',foreignAmount:'1',fxRate:'1.15'});
function snap(e:AccountingEngine,date:string,spot:string,mark='0'){
  return reportBundle(e.states.values(),e.instruments,e.modules,{X:mark,'FX:EUR':spot},date);
}
test('resettable cross-currency principal uses signed historical derivative basis and retains gross foreign claims beyond principal closure',()=>{
  const en=new AccountingEngine([i]);en.replay([ev('cap','DEPOSIT',d0,{amount:'2000'}),ev('eur','DEPOSIT',d0,{currency:'EUR',amount:'2',fxRate:'1.25'}),open,first]);
  let b=snap(en,d0,'1.25');assert.deepEqual([b.accounting[0].nav,b.accounting[0].baseCash,b.accounting[0].foreignCashBasis,b.otcLots![0].cleanCarryingUsd],['2002.5','1000','1002.5','0']);
  en.apply(coupon);en.apply(reset);b=snap(en,d1,'1');let r=b.accounting[0];
  assert.deepEqual([r.costBasis,r.receivable,r.payable,r.income,r.nav,b.holdings[0].cleanCostBasis,b.holdings[0].unrealizedPnl],['-200','1','0.8','0.2','2002.2','-200','200']);
  assert.equal(b.lotReconciliation[0].reconciled,true);
  const due=snap(en,'2025-11-12','1.05').accounting[0];assert.deepEqual([due.payable,due.otcLots![0].claimFxUnrealizedUsd],['0.84','-0.04']);
  en.apply(pay);en.apply(cp2);en.apply(final);b=snap(en,d2,'1.12');r=b.accounting[0];
  assert.deepEqual([b.holdings.length,b.otcLots![0].cleanRealized,r.costBasis,r.receivable,r.payable], [0,'100','0','1','1.12']);
  en.apply(last);b=snap(en,p2,'1.15');r=b.accounting[0];
  assert.deepEqual([r.nav,r.income,r.baseCash,r.currencyCash![0].quantity,r.receivable,r.payable,b.otcLots![0].xccy!.claimFxRealized],['2002.23','0.1','2002','0.2','0','0','-0.09']);
  assert.equal(new D('2002.5').add(r.realizedPnl).add(r.unrealizedPnl).add(r.income).toFixed(),r.nav);
  const journal=en.states.get('P')!.journals.filter(j=>j.eventId==='p1'&&j.currency==='EUR');
  assert.equal(journal.reduce((s,j)=>s.add(j.debit).sub(j.credit),new D(0)).toFixed(),'0');
});
test('gross currency obligations cannot be funded by a different currency and invalid resets preserve the complete source state',()=>{
  const en=new AccountingEngine([i]);en.replay([ev('cap','DEPOSIT',d0,{amount:'999'}),open]);const before=structuredClone(en.states);
  assert.throws(()=>en.apply(first),/Insufficient USD/);assert.deepEqual(en.states,before);
  assert.throws(()=>snap(en,d1,'1'),/Missing initial/);
  en.apply(ev('one','DEPOSIT',d0,{amount:'1'}));en.apply(first);
  for(const bad of [{...reset,newForeignNotional:'999'}, {...coupon,periodEnd:p1},{...coupon,fixingSourceId:undefined},{...first,id:'duplicate'}])assert.throws(()=>en.apply(bad));
  en.apply(coupon);const prior=structuredClone(en.states);assert.throws(()=>en.apply({...reset,newForeignNotional:'999'}));assert.deepEqual(en.states,prior);
  assert.throws(()=>snap(en,p1,'1'),/notional reset/);en.apply(reset);assert.throws(()=>en.apply({...reset,id:'dup-mtm'}),/accrual boundary/);
  assert.throws(()=>en.apply({...pay,usdAmount:'9'}));assert.throws(()=>en.apply({...pay,fee:'5'}),/prefunded/);en.apply(ev('fee-cap','DEPOSIT',p1,{amount:'1'}));en.apply({...pay,fee:'1'});assert.equal(snap(en,p1,'1.05').accounting[0].fees,'1');
  assert.throws(()=>en.apply({...pay,id:'duplicate'}));assert.throws(()=>en.apply({...final,phase:'INITIAL'}));
});
test('short principal leg reversal, signed accrued claims and zero coupon legs require gross payments only for open claims',()=>{
  const en=new AccountingEngine([{...i,otcTerms:{...t,usdFixedRate:'0'}}]);
  en.replay([ev('eur','DEPOSIT',d0,{currency:'EUR',amount:'1000',fxRate:'1.25'}),{...open,side:'SHORT'}]);
  assert.deepEqual([snap(en,d0,'1.25').otcLots![0].accruedForeignLocal,snap(en,d0,'1.25').accounting[0].accruedIncome],['0','0']);
  en.apply(first);assert.throws(()=>snap(en,p1,'1'),/coupon reset/);
  assert.throws(()=>en.apply(reset),/next contractual/);en.apply(coupon);en.apply(reset);
  const b=snap(en,d1,'1');assert.deepEqual(b.otcLots![0].claims.map(c=>[c.status,c.localSigned]),[['NO_CASH_DUE','0'],['OPEN','0.8']]);
  en.apply({...pay,usdAmount:'0'});en.apply(cp2);
  assert.throws(()=>snap(en,p2,'1.15'),/Missing final/);assert.equal(snap(en,d2,'1.1').otcLots![0].accruedIncomeUsd,'0');
  en.apply(final);en.apply({...last,usdAmount:'0'});assert.equal(snap(en,p2,'1.15').otcLots![0].xccy!.claimFxRealized,'0.09');
});
test('XCCY calendar, supported currency, exact cash grids and settlement family are explicit',()=>{
  const tt=(changes:Partial<XccyTerms>)=>({...i,otcTerms:{...t,...changes}});
  for(const bad of [{foreignCurrency:'USD'},{foreignCurrency:'ZZZ'},{usdNotional:'1.001'},{initialForeignNotional:'0.001'},
    {principalResetDates:[d0]},{principalResetDates:[p1]},{principalResetDates:[d1,d1]}])assert.throws(()=>new AccountingEngine([tt(bad)]));
  const en=new AccountingEngine([i]);en.replay([ev('cap','DEPOSIT',d0,{amount:'10'}),{...open,quantity:'0.000001'}]);
  assert.throws(()=>en.apply({...first,usdAmount:'0.001',foreignAmount:'0.0008'}),/grid/);
  assert.throws(()=>en.apply(ev('bad','OTC_PAYMENT',d0,{...identity,amount:'0',obligationId:'n'})),/gross currency/);
  const n:Instrument={...i,assetClass:'fx-forward',otcTerms:{profile:'USD_SETTLED_NDF_V1',referenceCurrency:'EUR',settlementCurrency:'USD',referenceNotional:'100',quoteOrientation:'USD_PER_REFERENCE',strikeRate:'1',fixingDate:d2,paymentDate:p2}};
  const other=new AccountingEngine([n]);other.apply(open);assert.throws(()=>other.apply(first),/XCCY profile/);
  assert.throws(()=>other.apply(ev('tr','TRS_RESET',d0,{...identity,periodEnd:d0,referencePrice:'0',fixingSourceId:'s'})),/TRS profile/);
});
test('foreign claim direction survives 18-place USD rounding at recognition and later valuation',()=>{
  for(const side of ['LONG','SHORT'] as const)for(const [recognition,valuation] of [['1','0.000000000000000001'],['0.000000000000000001','1']] as const){
    const en=new AccountingEngine([{...i,otcTerms:{...t,foreignFixedRate:'0.00045',principalResetDates:[]}}]);
    en.replay([ev('usd','DEPOSIT',d0,{amount:'2000'}),ev('eur','DEPOSIT',d0,{currency:'EUR',amount:'1000',fxRate:'1.25'}),{...open,side},first,{...coupon,fxRate:recognition}]);
    const b=snap(en,d1,valuation),lot=b.otcLots![0],r=b.accounting[0],c=lot.claims.find(c=>c.currency==='EUR')!,v=valuation==='1'?'0.01':'0';
    assert.equal(c.localSigned,side==='LONG'?'-0.01':'0.01');
    assert.deepEqual([r.receivable,r.payable,lot.outstandingReceiveUsd,lot.outstandingPayUsd],side==='LONG'?['1',v,'1',v]:[v,'1',v,'1']);
  }
});
