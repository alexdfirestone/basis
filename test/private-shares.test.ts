import {EventStore} from '../src/api/store.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import {normalizeMarketObservation,resolveMarketRows,normalizeMarketDataRequest} from '../src/core/market-data.js';
import {pricesWithEvidence} from '../src/core/profile-valuations.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';

const i:Instrument={id:'PVT',assetClass:'equity',currency:'USD',name:'Legal shares',privateShareTerms:{profile:'USD_REGISTERED_PRIVATE_LEGAL_SHARES_V1',issuerId:'ISS',legalClassId:'A',classKind:'PREFERRED',valuationSource:'COMMITTEE',shareIncrement:'1',sourceRef:'register'}};
const t=i.privateShareTerms!;
function ev(id:string,type:AccountingEvent['type'],day:number,fields:Partial<AccountingEvent>={}):AccountingEvent{
 const date='2025-01-'+String(day).padStart(2,'0');
 return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T20:00:00Z',...(type==='DEPOSIT'||type==='SETTLE'?{}:{instrumentId:i.id}),...fields};
}
function buy(id:string,day:number,q:string,price:string){const e=ev(id,'BUY',day,{price,fee:'1',quantity:q});return {...e,settlementDate:e.effectiveDate}}
function start(pooled=false){const engine=new AccountingEngine([i],pooled?{pooledAverageCostBooks:{P:['PVT']}}:{});engine.apply(ev('F','DEPOSIT',1,{amount:'1000'}));for(const [id,day,price]of [['A',2,'10'],['B',3,'20']]as const){
 engine.apply(buy(id,day,'10',price));engine.apply(ev('pay'+id,'SETTLE',day,{tradeId:id}));
}return engine}
const fix=ev('FIX','PRIVATE_SHARE_DISTRIBUTION_FIX',4,{sourceRef:'reg',claimId:'ROC',recordDate:'2025-01-04',payDate:'2025-01-06',registeredQuantity:'20',ordinaryPerShare:'0',returnOfCapitalPerShare:'12',confirmedGrossAmount:'240'});
const div=ev('DIV','PRIVATE_SHARE_DISTRIBUTION_FIX',5,{sourceRef:'reg2',claimId:'INC',recordDate:'2025-01-05',payDate:'2025-01-07',registeredQuantity:'20',ordinaryPerShare:'0.5',returnOfCapitalPerShare:'0',confirmedGrossAmount:'10'});
const pay=ev('PAY','PRIVATE_SHARE_DISTRIBUTION_PAY',6,{sourceRef:'custodian',claimId:'ROC',confirmedGrossAmount:'240',election:{kind:'CASH'}});
const reinvest=ev('STOCK','PRIVATE_SHARE_DISTRIBUTION_PAY',7,{sourceRef:'custodian',claimId:'INC',confirmedGrossAmount:'10',election:{kind:'REINVEST',price:'5',sharesIssued:'2',issuanceSourceRef:'transfer-agent'}});
function evidence(date:string,value='3',knownAt?:string){const row=normalizeMarketObservation({id:'MARK',kind:'PRICE',key:'PVT',currency:'USD',convention:'PER_UNIT',value,source:'COMMITTEE',observedAt:date+'T18:00:00Z',recordedAt:date+'T19:00:00Z'});const req=normalizeMarketDataRequest({source:'COMMITTEE',keys:['PVT'],asOf:date,maxAgeDays:2,...(knownAt?{knownAt}:{})});return {selected:resolveMarketRows([row],req),maxAgeDays:2}}
function bundle(e:AccountingEngine,day:number,value='3'){const date='2025-01-'+String(day).padStart(2,'0'),v=evidence(date,value);return reportBundle(e.states.values(),e.instruments,e.modules,pricesWithEvidence(v.selected.prices,v,date),date)}
test('confirmed ROC and delivered reinvestment preserve legal shares, native costs, per-lot excess gain, fixed claims and pooled basis',()=>{
 for(const pooled of [false,true]){
  const e=start(pooled);e.apply(fix);let b=bundle(e,4);assert.equal(b.accounting[0].nav,'998');assert.equal(b.accounting[0].costBasis,pooled?'60':'80');assert.equal(b.accounting[0].realizedPnl,pooled?'0':'20');
  e.apply(div);e.apply(pay);e.apply(reinvest);b=bundle(e,7);assert.deepEqual([b.holdings[0].quantity,b.accounting[0].cash,b.accounting[0].receivable,b.accounting[0].income,b.accounting[0].costBasis,b.accounting[0].nav],['22','938','0','10',pooled?'70':'90','1004']);
  assert.equal(b.privateShares![0].claims[1].issuanceSourceRef,'transfer-agent');assert.equal(b.openTaxLots.find(x=>x.lotId==='STOCK')!.originalCleanCostBasis,'10');
  assert.equal(bundle(e,7,'0').accounting[0].nav,'938');assert.equal(b.lotReconciliation[0].reconciled,true);
 }
});
test('close-of-record requires settled original units and confirmed source; ordinary private dividends and incoming successor rights require explicit agreements',()=>{
 const e=start();for(const patch of [{recordDate:'2025-01-03'},{registeredQuantity:'19'},{sourceRef:' '},{price:'3'},{payDate:'2025-01-01'},{returnOfCapitalPerShare:'0'},{confirmedGrossAmount:'239'}])assert.throws(()=>e.apply({...fix,...patch}));
 assert.throws(()=>e.apply({...fix,effectiveDate:'2025-01-03',recordDate:'2025-01-03'}));
 e.apply(fix);assert.throws(()=>e.apply(buy('bad',4,'1','1')));assert.throws(()=>e.apply({...fix,id:'dup'}));
 assert.throws(()=>e.apply(ev('pik','DIVIDEND',5,{amount:'10'})));assert.throws(()=>e.apply(ev('in','EQUITY_MERGER',5,{targetInstrumentId:'PVT'})));
 assert.throws(()=>e.apply({...pay,effectiveDate:'2025-01-05'}));e.apply(div);e.apply(pay);
 for(const election of [undefined,{kind:'REINVEST',price:'4',sharesIssued:'2',issuanceSourceRef:'custodian'},{kind:'REINVEST',price:'5',sharesIssued:'2'},{kind:'REINVEST',price:'4',sharesIssued:'2.5',issuanceSourceRef:'doc'}]as const)assert.throws(()=>e.apply({...reinvest,election}));
 e.apply(reinvest);assert.throws(()=>e.apply({...reinvest,id:'twice'}));
 const late=start();late.apply(buy('new',4,'1','1'));assert.throws(()=>bundle(late,4));assert.throws(()=>late.apply({...fix,effectiveDate:'2025-01-05',recordDate:'2025-01-05'}));assert.throws(()=>late.apply(ev('late','SETTLE',5,{tradeId:'new'})));
});
test('legal class and quote evidence require exact identity and version',()=>{
 assert.throws(()=>new AccountingEngine([i,{...i,id:'SECOND'}]));assert.throws(()=>new AccountingEngine([{...i,currency:'EUR'}]));
 assert.throws(()=>new AccountingEngine([{...i,privateShareTerms:{...t,odd:1} as typeof t}]));
 const e=start(),date='2025-01-03',v=evidence(date);assert.throws(()=>reportBundle(e.states.values(),e.instruments,e.modules,{PVT:'3'},date));
 for(const patch of [{asOf:'2025-01-04'},{knownAt:'2025-02-01T00:00:00Z'},{observations:[...v.selected.observations,...v.selected.observations]},{observations:[{...v.selected.observations[0],ageDays:1}]}])assert.throws(()=>pricesWithEvidence({PVT:'3'},{...v,selected:{...v.selected,...patch}},date));
 assert.throws(()=>pricesWithEvidence({PVT:'3.1'},v,date));const wrong=evidence(date);wrong.selected.source='OTHER';wrong.selected.observations[0].source='OTHER';
 assert.throws(()=>reportBundle(e.states.values(),e.instruments,e.modules,pricesWithEvidence({PVT:'3'},wrong,date),date));
});
test('fixed rights survive a complete specific-lot exit and a later actual issuance uses its own legal-share lot',()=>{
 const e=start();e.apply(div);
 const sale=ev('SELL','SELL',6,{quantity:'20',price:'3',settlementDate:'2025-01-06',disposalMethod:'SPECIFIC',lotSelections:[{lotId:'A',quantity:'10'},{lotId:'B',quantity:'10'}]});
 e.apply(sale);e.apply(ev('paid','SETTLE',6,{tradeId:'SELL'}));const b=reportBundle(e.states.values(),e.instruments,e.modules,{},'2025-01-06');
 assert.equal(b.privateShares![0].valuation,null);assert.equal(b.accounting[0].receivable,'10');
 e.apply({...reinvest,id:'["issue","1"]'});assert.equal(bundle(e,7).holdings[0].quantity,'2');
 const blank=new AccountingEngine([i]);blank.apply(ev('fund','DEPOSIT',1,{amount:'100'}));assert.throws(()=>blank.apply(fix),/No registered/);assert.equal(reportBundle(blank.states.values(),blank.instruments,blank.modules,{},'2025-01-04').privateShares,undefined);
 const o={...i,id:'PUBLIC',privateShareTerms:undefined};const mixed=new AccountingEngine([i,o]);mixed.apply(ev('f','DEPOSIT',1,{amount:'10'}));mixed.apply({...buy('p',2,'1','2'),instrumentId:'PUBLIC'});mixed.apply(ev('ps','SETTLE',2,{tradeId:'p'}));
 assert.equal(reportBundle(mixed.states.values(),mixed.instruments,mixed.modules,{PUBLIC:'2'},'2025-01-02').privateShares,undefined);
});
test('separate knowledge/economic dates bind dated values and keep the original register after correction',()=>{
 const date='2025-01-03',old='2025-01-03T22:00:00Z',v=evidence(date,'7',old);const e=new AccountingEngine([i]);e.replay([ev('f','DEPOSIT',1,{amount:'10'}),buy('x',2,'1','5'),ev('s','SETTLE',2,{tradeId:'x'})],{knownAt:old});
 const marked=pricesWithEvidence({PVT:'7'},v,date,old);assert.equal(reportBundle(e.states.values(),e.instruments,e.modules,marked,date).privateShares![0].claims.length,0);
 const noLimit=evidence(date,'7');assert.throws(()=>reportBundle(e.states.values(),e.instruments,e.modules,pricesWithEvidence({PVT:'7'},noLimit,date),date));
 const wider=evidence(date,'7','2025-01-04T20:00:00Z');assert.throws(()=>reportBundle(e.states.values(),e.instruments,e.modules,pricesWithEvidence({PVT:'7'},wider,date,wider.selected.knownAt),date));
 const m=start();m.apply(div);m.apply({...fix,id:'another',claimId:'ROC2',effectiveDate:'2025-01-07',recordDate:'2025-01-07',payDate:'2025-01-08'});assert.throws(()=>m.apply(reinvest),/record boundary/);
});

test('a private class cannot be registered twice across distinct durable writes',()=>{
 const store=new EventStore(':memory:');try{
  store.appendInstruments([i]);const before=store.verifyIntegrity();assert.throws(()=>store.appendInstruments([{...i,id:'alias'}]),/Duplicate registered/);
  store.appendInstruments([i]);assert.deepEqual(store.verifyIntegrity(),before);
 }finally{store.close()}
});

test('one half-cent gross rounds to zero and closes the register without a payment obligation',()=>{
 const small={...i,privateShareTerms:{...t,shareIncrement:'0.001'}},e=new AccountingEngine([small]);e.apply(ev('F','DEPOSIT',1,{amount:'100'}));e.apply(buy('A',2,'0.01','100'));e.apply(ev('S','SETTLE',2,{tradeId:'A'}));
 e.apply({...div,registeredQuantity:'0.01',confirmedGrossAmount:'0'});const b=bundle(e,5);assert.equal(b.privateShares![0].claims[0].status,'NO_CASH_DUE');assert.equal(b.accounting[0].income,'0');
 assert.throws(()=>e.apply({...pay,claimId:'INC',effectiveDate:'2025-01-07',confirmedGrossAmount:'0'}));
});

test('private trade cash uses exact aggregate cents while marks and the underlying unit price retain precision',()=>{
 const e=start(),before=structuredClone(e.states);
 const d='2025-01-04';
 for(const side of ['BUY','SELL']as const){
  for(const [price,fee]of [['10.005','0'],['10','0.005'],['10.005','0.005']]){
   const x=ev('reject',side,4,{quantity:'1',price,fee,settlementDate:d});
   assert.throws(()=>e.apply(x),/exactly representable in USD cents/);assert.deepEqual(e.states,before);
  }
 }
 e.apply(ev('valid','BUY',4,{quantity:'2',price:'10.005',fee:'0.01',settlementDate:d}));
 e.apply(ev('valid-cash','SETTLE',4,{tradeId:'valid'}));
 assert.equal(e.states.get('P')!.cash,'677.98');
 e.apply(ev('valid-sale','SELL',4,{quantity:'2',price:'10.005',fee:'0.01',settlementDate:d}));
 e.apply(ev('valid-sale-cash','SETTLE',4,{tradeId:'valid-sale'}));
 assert.equal(e.states.get('P')!.cash,'697.98');
 const tiny=new AccountingEngine([{...i,privateShareTerms:{...t,shareIncrement:'0.001'}}]);
 tiny.apply(ev('fund','DEPOSIT',1,{amount:'100'}));
 assert.throws(()=>tiny.apply(buy('below-ledger-quantum',2,'0.001','0.000000000000000001')),/Clean trade principal/);
 const legacy=new AccountingEngine([{id:i.id,name:'Ordinary shares',assetClass:'equity',currency:'USD'}]);
 legacy.apply(ev('capital','DEPOSIT',1,{amount:'100'}));
 legacy.apply({...buy('plain',2,'1','10.005'),fee:'0.001'});legacy.apply(ev('plain-cash','SETTLE',2,{tradeId:'plain'}));
 assert.equal(legacy.states.get('P')!.cash,'89.994');
});

test('profile settlement checks the actual invoiced amount from instrument dispatch',()=>{
 const native=new AccountingEngine([i]).modules.get('equity')!;
 for(const [principal,accrued,message]of [['NaN','0','Clean trade principal'],['10','0.005','Settlement invoice']]){
  const e=new AccountingEngine([i],{modules:[{...native,tradePrincipal:()=>principal,accruedInterest:()=>accrued}]});
  e.apply(ev('F','DEPOSIT',1,{amount:'100'}));const before=structuredClone(e.states);
  assert.throws(()=>e.apply(buy('custom',2,'1','10')),new RegExp(message));assert.deepEqual(e.states,before);
 }
});

test('a private trade pays its own cent invoice in a cash pool carrying a legacy subcent balance',()=>{
 const publicStock:Instrument={id:'PUBLIC',name:'Ordinary USD shares',currency:'USD',assetClass:'equity'};
 const e=new AccountingEngine([publicStock,i]);
 e.apply(ev('capital','DEPOSIT',1,{amount:'10'}));
 e.apply({...buy('old-policy',2,'1','1.005'),instrumentId:'PUBLIC',fee:'0'});
 e.apply(ev('old-cash','SETTLE',2,{tradeId:'old-policy'}));
 e.apply({...buy('new-policy',3,'1','1'),fee:'0.01'});
 e.apply(ev('new-cash','SETTLE',3,{tradeId:'new-policy'}));
 assert.equal(e.states.get('P')!.cash,'7.985');
});
