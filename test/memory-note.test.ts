import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {reportBundle} from '../src/reports/bundle.js';
import {pricesWithEvidence} from '../src/core/profile-valuations.js';
import {normalizeMarketObservation,resolveMarketRows,normalizeMarketDataRequest} from '../src/core/market-data.js';
import {syntheticNote,runNoteModuleChecks} from '../src/validation/memory-note-checks.js';
import {memoryNoteModule} from '../src/instruments/memory-note.js';
import {noteResults} from '../src/core/note-observations.js';
import {EventStore} from '../src/api/store.js';
import {AccountingService} from '../src/api/service.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import type {NoteObservation} from '../src/core/memory-note-types.js';
const note=syntheticNote(),t=note.noteTerms!;
function ev(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent{
 return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T22:00:00Z',...(type==='DEPOSIT'||type==='SETTLE'?{}:{instrumentId:'NOTE'}),...fields};
}
function obs(k:number,levels:Record<string,string>,x:Partial<NoteObservation>={}):NoteObservation{
 const date=t.periods[k-1].fixDate;return {id:'OBS'+k,type:'NOTE_OBSERVATION',instrumentId:'NOTE',effectiveDate:date,index:k,levels,observedCloseAt:date+'T20:00:00Z',evidenceAvailableAt:date+'T20:05:00Z',recordedAt:date+'T21:00:00Z',sourceRef:'agent'+k,...x};
}
const low={A:'55',B:'220',C:'280'},equal={A:'100',B:'201',C:'301'},above={A:'101',B:'201',C:'301'};
const facts=[obs(1,low),obs(2,equal),obs(3,above)];
const start=ev('CAP','DEPOSIT',t.issueDate,{amount:'5000'}),buys=[start];
for(const [id,price] of [['A','98'],['B','102']])buys.push(ev(id,'BUY',t.issueDate,{quantity:'1',price,fee:'1',settlementDate:t.issueDate}),ev(id+'-settle','SETTLE',t.issueDate,{tradeId:id}));
function fix(k:number,c:string,p='0',q='2'){return ev('FIX'+k,'NOTE_HOLDER_FIX',t.periods[k-1].fixDate,{sourceRef:'confirm'+k,observationEventId:'OBS'+k,registeredQuantity:q,confirmedCouponCash:c,confirmedPrincipalCash:p})}
function pay(k:number,component:'COUPON'|'PRINCIPAL',v:string,date=t.periods[k-1].payDate){return ev('PAY'+k+component,'NOTE_CASH_PAYMENT',date,{holderFixEventId:'FIX'+k,sourceRef:'wire',component,confirmedGrossAmount:v})}
function runtime(f=facts,events=buys,knownAt?:string){const e=new AccountingEngine([note],{instrumentFacts:f,factKnownAt:knownAt});e.replay(events,{knownAt});return e}
function b(e:AccountingEngine,date:string,price?:string,knownAt?:string){
 let prices:Record<string,string>={};
 if(price){const req=normalizeMarketDataRequest({asOf:date,source:'NOTE-VALUES',keys:['NOTE'],maxAgeDays:1,...(knownAt?{knownAt}:{})}),row=normalizeMarketObservation({id:'NOTE-MARK',kind:'PRICE',key:'NOTE',currency:'USD',convention:'PER_100_FACE',value:price,source:'NOTE-VALUES',observedAt:date+'T18:00:00Z',recordedAt:date+'T19:00:00Z'}),selected=resolveMarketRows([row],req);prices=pricesWithEvidence(selected.prices,{selected,maxAgeDays:1},date,knownAt)}
 return reportBundle(e.states.values(),e.instruments,e.modules,prices,date);
}
test('one issuer memory chain recognizes coupons only when fixed and leaves earlier unpaid debt after note retirement and payment',()=>{
 const e=runtime();assert.equal(b(e,t.issueDate,'100').accounting[0].nav,'4998');
 e.apply(fix(1,'0'));assert.equal(b(e,t.periods[0].fixDate,'99').accounting[0].nav,'4978');e.apply(fix(2,'181.50'));
 let r=b(e,t.periods[1].fixDate,'100');assert.deepEqual([r.accounting[0].nav,r.accounting[0].income,r.accounting[0].receivable],['5179.5','181.5','181.5']);
 e.apply(fix(3,'90.75','2000'));r=b(e,t.periods[2].fixDate);assert.equal(r.accounting[0].receivable,'2272.25');assert.equal(r.holdings.length,0);
 assert.deepEqual(r.disposalTaxLots.map(x=>[x.lotId,x.realizedPnl]),[['A','20'],['B','-20']]);e.apply(pay(3,'COUPON','90.75'));e.apply(pay(3,'PRINCIPAL','2000'));
 r=b(e,t.maturityDate);assert.deepEqual([r.accounting[0].cash,r.accounting[0].receivable,r.accounting[0].nav],['5088.75','181.5','5270.25']);
 e.apply(pay(2,'COUPON','181.5','2025-04-08'));assert.equal(b(e,'2025-04-08').accounting[0].cash,'5270.25');
});
test('terminal trigger and relative return determine principal at zero or fractional recovery and consume the whole cost',()=>{
 for(const [levels,cash,loss]of [[{A:'70',B:'100',C:'210'},'1000','-1000'],[{A:'0',B:'180',C:'270'},'0','-2000']]as const){
  const f=[obs(1,low),obs(2,low),obs(3,levels)],e=runtime(f,[...buys,fix(1,'0'),fix(2,'0'),fix(3,'0',cash)]);
  const r=b(e,t.maturityDate);assert.equal(r.accounting[0].realizedPnl,loss);assert.equal(r.accounting[0].receivable,cash);assert.equal(r.structuredNoteObservations![0].observations.at(-1)!.memoryAfter,0);
 }
});
test('zero and two holders share one global fact result, while all user-specified portfolio names and typed ID namespaces remain valid',()=>{
 const e=runtime([facts[0]],[]);assert.equal(e.states.size,0);assert.equal(noteResults(e.instruments.get('NOTE')!)[0].memoryAfter,1);assert.equal(b(e,t.periods[0].fixDate).accounting.length,0);
 const d='2025-02-10',events=[...buys,fix(1,'0'),fix(2,'181.5')];
 events.push(...[ev('F-other','DEPOSIT',d,{amount:'2000'}),ev('OBS1','BUY',d,{quantity:'1',price:'100',settlementDate:d}),ev('S-other','SETTLE',d,{tradeId:'OBS1'}),{...fix(2,'90.75','0','1'),id:'fix-other'}].map(x=>({...x,portfolioId:'@issuer-facts'})));
 const valid=runtime(facts,events),r=b(valid,t.periods[1].fixDate,'100');assert.deepEqual(r.accounting.map(a=>a.income),['181.5','90.75']);
 assert.equal(r.structuredNoteObservations![0].observations.length,2);assert.equal(r.structuredNoteObservations![0].observations[1].memoryBefore,1);
});
test('global fact knowledge and newly introduced intermediate revision boundaries enforce source consistency atomically',()=>{
 const store=new EventStore(':memory:'),s=new AccountingService(store);
 try{store.appendInstruments([note]);const fx1=fix(1,'0'),fx2=fix(2,'181.5'),pay2=pay(2,'COUPON','181.5');s.appendLedgerBatch(facts.slice(0,2),[...buys,fx1,fx2,pay2]);const initial=store.verifyIntegrity();
  assert.deepEqual(store.events().map(x=>x.id),[...buys,fx1,fx2,pay2].map(x=>x.id));assert.equal(store.instrumentFacts().length,2);
  const time='2025-04-20T12:00:00Z',correct=obs(1,equal,{id:'OBS1-new',supersedes:'OBS1',recordedAt:time});
  const amendments=[{...fx1,id:'FIX1-new',supersedes:fx1.id,confirmedCouponCash:'90.75'},{...fx2,id:'FIX2-new',supersedes:fx2.id,confirmedCouponCash:'90.75'},{...pay2,id:'PAY2-new',supersedes:pay2.id,confirmedGrossAmount:'90.75'}].map(x=>({...x,recordedAt:time}));
  assert.throws(()=>s.appendLedgerBatch([correct],amendments.map(x=>({...x,recordedAt:'2025-04-21T12:00:00Z'}))));assert.deepEqual(store.verifyIntegrity(),initial);
  s.appendLedgerBatch([correct],amendments);const now=runtime(store.instrumentFacts(),store.events()),old=runtime(store.instrumentFacts(),store.events(),'2025-04-10T00:00:00Z');
  assert.deepEqual([b(now,t.periods[1].payDate,'100').accounting[0].cash,b(old,t.periods[1].payDate,'100','2025-04-10T00:00:00Z').accounting[0].cash],['3088.75','3179.5']);
  const early=runtime(store.instrumentFacts(),[],'2025-02-03T19:59:59Z');assert.equal(noteResults(early.instruments.get('NOTE')!).length,0);
 }finally{store.close()}
});
test('registered module callback validation has independent seeded value and input checks',()=>{
 assert.ok(runNoteModuleChecks(memoryNoteModule,{seed:2,cases:8}).checks>24);
});
test('issuer consensus rejects incompatible terms and preserves separate source and portfolio financial namespaces',()=>{
 const bad=(x:object)=>({...note,noteTerms:{...t,...x} as typeof t});
 for(const v of [bad({profile:'BARCLAYS_BEST_ESCAPE'}),bad({principalPolicy:'BEST_PERFORMER_ESCAPE'}),bad({cashPolicy:'PER_LOT_CENTS'}),bad({underliers:t.underliers.slice(1)}),bad({underliers:[...t.underliers.slice(0,2),t.underliers[1]]}),bad({firstCallableIndex:5}),bad({periods:[]}),bad({periods:t.periods.map((p,k)=>k===1?{...p,index:5}:p)}),bad({maturityDate:'2025-04-09'}),bad({issuerId:' '}),bad({securityId:'UNKNOWN'}),bad({securityId:'06376D7K4'}),bad({underliers:t.underliers.map(x=>({...x,trigger:'30'}))}),{...note,currency:'EUR'}])assert.throws(()=>new AccountingEngine([v]));
 assert.throws(()=>new AccountingEngine([note,{...note,id:'ALIAS'}]));
 const no=new AccountingEngine([note]);assert.throws(()=>no.apply(fix(1,'0')));
 const src=facts[0],invalid=[
  [src,{...src,id:'twice'}],[src,{...src,levels:equal}],[facts[1]],[obs(1,above),obs(2,above),facts[2]],
  [{...src,instrumentId:'BAD'}],[{...src,index:4}],[{...src,sourceRef:' '}],[{...src,portfolioId:'P'} as NoteObservation],
  [{...src,evidenceAvailableAt:src.effectiveDate+'T19:00:00Z'}],[{...src,levels:{A:'1',B:'2'}}],[{...src,levels:{...low,D:'40'}}],
  [src,{...src,id:'bad',supersedes:'unknown'}],[src,{...src,id:'bad',supersedes:src.id}]];
 for(const f of invalid)assert.throws(()=>new AccountingEngine([note],{instrumentFacts:f}));
 const store=new EventStore(':memory:');try{store.appendInstruments([note]);const svc=new AccountingService(store);svc.appendLedgerBatch([src,src],[]);assert.throws(()=>store.appendInstruments([{...note,id:'ALIAS'}]));
  assert.equal(store.instrumentFacts().length,1);assert.equal(store.events().length,0);assert.equal(store.verifyIntegrity().schemaVersion,5);
 }finally{store.close()}
});
test('missing prerequisites, changed eligibility, future funding and partial payments cannot substitute for holder confirmation',()=>{
 const e=runtime();assert.throws(()=>b(e,t.periods[0].fixDate,'99'),/holder/);
 for(const x of [{registeredQuantity:'1'},{confirmedCouponCash:'10'},{observationEventId:'other'},{sourceRef:' '},{recordedAt:'2025-02-03T19:00:00Z'}])assert.throws(()=>e.apply({...fix(1,'0'),...x}));
 assert.throws(()=>e.apply(ev('early','SELL',t.periods[0].fixDate,{quantity:'1',price:'95',settlementDate:t.periods[0].fixDate})));e.apply(fix(1,'0'));
 assert.throws(()=>e.apply(ev('badincome','DIVIDEND','2025-02-05',{amount:'1'})));
 const no=runtime([],[]);no.apply(start);const second=ev('later','BUY','2025-02-10',{quantity:'1',price:'98',settlementDate:'2025-02-10'});assert.throws(()=>no.apply(second),/global observation/);
 const unsettled=runtime(facts,[start,buys[1]]);assert.throws(()=>unsettled.apply(fix(1,'0','0','1')),/Unsettled/);
 e.apply(fix(2,'181.5'));assert.throws(()=>e.apply(pay(2,'COUPON','180')));e.apply(pay(2,'COUPON','181.5'));assert.throws(()=>e.apply({...pay(2,'COUPON','181.5'),id:'again'}));
 e.apply(fix(3,'90.75','2000'));assert.throws(()=>e.apply({...second,effectiveDate:'2025-04-04',settlementDate:'2025-04-04'}),/retired/);
});
test('a later corrected issuer level that preserves the confirmed cash result preserves unchanged holder input',()=>{
 const x=obs(1,{...low,A:'50'},{id:'OBS1-verified',supersedes:'OBS1',recordedAt:'2025-04-20T12:00:00Z'});
 const e=runtime([...facts,x],[...buys,fix(1,'0'),fix(2,'181.5')]);const row=b(e,t.periods[1].fixDate,'100').structuredNotes![0].fixes[0];
 assert.equal(row.referencedObservationEventId,'OBS1');assert.equal(row.observationEventId,'OBS1-verified');
 const sell=ev('SELL','SELL','2025-03-04',{quantity:'2',price:'100',settlementDate:'2025-03-04',disposalMethod:'SPECIFIC',lotSelections:[{lotId:'A',quantity:'1'},{lotId:'B',quantity:'1'}]});
 e.apply(sell);e.apply(ev('s','SETTLE','2025-03-04',{tradeId:'SELL'}));assert.equal(b(e,'2025-03-04').accounting[0].receivable,'181.5');
 e.apply(pay(2,'COUPON','181.5'));assert.equal(b(e,t.periods[1].payDate).accounting[0].cash,'5179.5');
});
test('BMO reference levels and confirmed ordinary schedule reject deviations from the mapped security',()=>{
 const schedule=['2025-05-21/2025-05-27','2025-08-20/2025-08-25','2025-11-19/2025-11-24','2026-02-19/2026-02-24','2026-05-20/2026-05-26','2026-08-19/2026-08-24','2026-11-19/2026-11-24','2027-02-19/2027-02-24','2027-05-19/2027-05-24','2027-08-19/2027-08-24','2027-11-19/2027-11-24','2028-02-18/2028-02-24'];
 const actual={...t,securityId:'06376D7K4',issuerId:'BMO',issueDate:'2025-02-24',maturityDate:'2028-02-24',periods:schedule.map((s,k)=>({index:k+1,fixDate:s.split('/')[0],payDate:s.split('/')[1]})),
  underliers:[['NVDA','139.23','83.54'],['MSFT','414.77','248.86'],['GOOG','187.13','112.28']].map(([id,initial,trigger])=>({id,initial,trigger,couponBarrier:trigger,callLevel:initial}))};
 const instrument={...note,noteTerms:actual};memoryNoteModule.validate(instrument);
 assert.throws(()=>memoryNoteModule.validate({...instrument,noteTerms:{...actual,firstCallableIndex:12}}));
 assert.throws(()=>memoryNoteModule.validate({...instrument,noteTerms:{...actual,periods:actual.periods.map((p,k)=>k? p:{...p,fixDate:'2025-05-22'})}}));
 const e=new AccountingEngine([note]);e.apply(start);assert.equal(b(e,t.issueDate).structuredNotes!.length,0);
 const publicOnly=new AccountingEngine([]);publicOnly.apply(start);assert.equal(b(publicOnly,t.issueDate).structuredNotes,undefined);
});

test('note clean cash and fees are exact account cents using the face and percent quote',()=>{
 const e=runtime([],buys),before=structuredClone(e.states),date=t.issueDate;
 for(const side of ['BUY','SELL']as const){
  for(const [price,fee]of [['99.0005','0'],['99','0.005'],['99.0005','0.005']]){
   assert.throws(()=>e.apply(ev('rejected',side,date,{quantity:'1',price,fee,settlementDate:date})),/exactly representable in USD cents/);
   assert.deepEqual(e.states,before);
  }
 }
 e.apply(ev('extra','BUY',date,{quantity:'2',price:'99.0005',fee:'0.01',settlementDate:date}));
 e.apply(ev('extra-cash','SETTLE',date,{tradeId:'extra'}));
 assert.equal(e.states.get('P')!.cash,'1017.98');
 e.apply(ev('exit-two','SELL',date,{quantity:'2',price:'99.0005',fee:'0.01',settlementDate:date}));
 e.apply(ev('exit-cash','SETTLE',date,{tradeId:'exit-two'}));
 assert.equal(e.states.get('P')!.cash,'2997.98');
});

test('custom note dispatch must produce a finite clean principal and a cent-representable settlement',()=>{
 const native=new AccountingEngine([note]).modules.get('structured-note')!;
 for(const [principal,accrued,message]of [['NaN','0','Clean trade principal'],['1000','0.001','Settlement invoice']]){
  const e=new AccountingEngine([note],{modules:[{...native,tradePrincipal:()=>principal,accruedInterest:()=>accrued}]});
  e.apply(start);const before=structuredClone(e.states);
  assert.throws(()=>e.apply(ev('malformed','BUY',t.issueDate,{quantity:'1',price:'100',settlementDate:t.issueDate})),new RegExp(message));assert.deepEqual(e.states,before);
 }
});

test('overlapping note registrations and inconsistent issuer corrections roll back the complete batch',()=>{
 const store=new EventStore(':memory:'),service=new AccountingService(store);
 try{
  store.appendInstruments([note]);
  const fresh=store.verifyIntegrity();
  const plain:Instrument={id:'PUBLIC',name:'Public common',assetClass:'equity',currency:'USD'};
  const incompatible:Instrument={...note,id:'BAD',securityCashPolicy:'SECURITY_CASH_MINOR_V1'};
  for(const invalid of [incompatible,{...plain,id:note.id}]){
   assert.throws(()=>new AccountingEngine([note,invalid]));
   assert.throws(()=>store.appendInstruments([plain,invalid]));
   assert.deepEqual(store.instruments(),[note]);assert.deepEqual(store.verifyIntegrity(),fresh);
  }
  const qDeposit={...start,id:'Q-deposit',portfolioId:'Q',amount:'77'};
  const first=fix(1,'0');service.appendLedgerBatch([facts[0]],[...buys,qDeposit,first]);
  const snapshot=store.verifyIntegrity(),priorEvents=store.events(),priorFacts=store.instrumentFacts();
  const asOf=t.periods[0].fixDate;
  const report=(knownAt?:string)=>JSON.parse(service.reportJson('accounting',{asOf,knownAt,portfolioIds:['Q'],prices:{},includeJournals:true})).portfolios;
  const original=report();assert.deepEqual([original[0].cash,original[0].nav],['77','77']);
  const time='2025-04-20T12:00:00Z',change=obs(1,equal,{id:'OBS1-refixed',supersedes:'OBS1',recordedAt:time});
  assert.throws(()=>service.appendLedgerBatch([change],[{...qDeposit,id:'Q-would-commit',amount:'9',recordedAt:time}]));
  assert.deepEqual(store.verifyIntegrity(),snapshot);assert.deepEqual(store.events(),priorEvents);assert.deepEqual(store.instrumentFacts(),priorFacts);
  service.appendLedgerBatch([change],[{...first,id:'FIX1-matched',supersedes:first.id,confirmedCouponCash:'90.75',recordedAt:time}]);
  assert.deepEqual(report(),original);assert.deepEqual(report('2025-04-19T12:00:00Z'),original);
 }finally{store.close()}
});
