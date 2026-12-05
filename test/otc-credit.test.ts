import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import type { Instrument,AccountingEvent } from '../src/core/types.js';
import type { CdsTerms } from '../src/core/otc-types.js';
import { reportBundle } from '../src/reports/bundle.js';
import { D } from '../src/core/money.js';
const start='2025-05-01',trigger='2025-05-11',auction='2025-05-12',scheduled='2025-06-01',pay='2025-06-03';
const t:CdsTerms={profile:'USD_CDS_V1',referenceEntityId:'ACME',creditEventType:'FAILURE_TO_PAY',notional:'100',premiumRate:'0.036',fixedDayCount:'ACT/360',
  periods:[{start,end:scheduled,paymentDate:pay}],protectionPaymentDate:pay,settlementMode:'FIXED_RECOVERY_CASH',fixedRecovery:'0.4'};
function instrument(terms:CdsTerms):Instrument{return {id:'CD',assetClass:'swap',name:'CDS',currency:'USD',issueDate:start,maturityDate:pay,otcTerms:terms}}
const bond:Instrument={id:'B',assetClass:'bond',name:'Deliverable bond',currency:'USD',faceValue:'100',couponRate:'0',couponFrequency:1,dayCount:'ACT/ACT ICMA',issueDate:'2024-10-01',maturityDate:'2027-10-01'};
function ev(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent {return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields}}
const id={instrumentId:'CD',otcLotId:'o'},cap=ev('f','DEPOSIT',start,{amount:'1000'}),o=ev('o','OTC_OPEN',start,{instrumentId:'CD',quantity:'1',side:'LONG'});
const credit=ev('credit','CDS_TRIGGER',trigger,{...id,creditEventType:'FAILURE_TO_PAY',fixingSourceId:'credit-committee'});
const cash=(source:string,kind:string,amount:string)=>ev('pay-'+kind,'OTC_PAYMENT',pay,{...id,obligationId:JSON.stringify(['o',source,kind]),amount});
function b(e:AccountingEngine,d:string,clean='0',bondPrice='40') {return reportBundle(e.states.values(),e.instruments,e.modules,{CD:clean,B:bondPrice},d)}
test('cash CDS protection and earned premium are gross with separate trigger and auction fixing vs fixed recovery',()=>{
  for(const mode of ['FIXED_RECOVERY_CASH','AUCTION_CASH'] as const){
    const {fixedRecovery,...base}=t;
    const e=new AccountingEngine([instrument({...base,settlementMode:mode,...(mode==='FIXED_RECOVERY_CASH'?{fixedRecovery}:{})})]);e.replay([cap,o,credit]);
    if(mode==='AUCTION_CASH'){
      const pending=b(e,trigger,'58');assert.deepEqual([pending.accounting[0].receivable,pending.accounting[0].accruedIncome,pending.holdings[0].cleanMarketValue,pending.accounting[0].payable],['0','0','58','0.1']);
      e.apply(ev('auction','CDS_AUCTION',auction,{...id,fixingSourceId:'auction-source',auctionPrice:'0.35'}));
    }
    const loss=mode==='AUCTION_CASH'?'65':'60',source=mode==='AUCTION_CASH'?'auction':'credit',r=b(e,auction).accounting[0];
    assert.deepEqual([r.realizedPnl,r.receivable,r.income,r.payable], [loss,loss,'-0.1','0.1']);
    e.apply(cash('credit','CREDIT_PREMIUM','0.1'));e.apply(cash(source,'CREDIT_LOSS',loss));
    assert.equal(b(e,pay).accounting[0].cash,new D(1000).add(loss).sub('0.1').toFixed());
  }
});
test('physical CDS transfers actual named bond lots and defers delivery reclassification until the bond moves',()=>{
  const {fixedRecovery,...plain}=t,terms:CdsTerms={...plain,settlementMode:'PHYSICAL_BOND',deliverableInstrumentId:'B'};
  for(const side of ['LONG','SHORT'] as const){
    const en=new AccountingEngine([instrument(terms),bond]);
    const own:AccountingEvent[]=side==='LONG'?[ev('b','BUY',start,{instrumentId:'B',quantity:'1',price:'80',settlementDate:start}),ev('bs','SETTLE',start,{tradeId:'b'})]:[];
    en.replay([cap,...own,{...o,side},{...credit,referencePrice:'40'}]);
    const snap=b(en,trigger,'0','40'),r=snap.accounting[0];
    assert.deepEqual([r.realizedPnl,r.income,snap.otcLots![0].credit!.physical!.quantity],[side==='LONG'?'60':'-60',side==='LONG'?'-0.1':'0.1','1']);
    const zero=b(en,pay,'0','0').accounting[0];
    assert.deepEqual([zero.receivable,zero.payable],side==='LONG'?['100','0.1']:['0.1','100']);
    const later=b(en,pay,'0','35'),f=later.otcLots![0];
    assert.equal(f.physicalDeliveryUnrealizedUsd,side==='LONG'?'5':'-5');
    assert.throws(()=>en.apply(cash('credit','PHYSICAL','60')));
    const delivery=ev('d','CDS_PHYSICAL_SETTLE',pay,{...id,referencePrice:'35',fixingSourceId:'settled-mark',...(side==='LONG'?{bondLotId:'b'}:{})});
    en.apply(delivery);en.apply(cash('credit','CREDIT_PREMIUM','0.1'));
    const final=b(en,pay,'0','35'),lot=final.otcLots![0];
    assert.equal(lot.credit!.status,'PHYSICALLY_SETTLED');
    assert.deepEqual([final.accounting[0].nav,lot.cleanRealized,final.openTaxLots.length],side==='LONG'?['1019.9','65',0]:['935.1','-65',1]);
    if(side==='LONG')assert.deepEqual([final.disposalTaxLots[0].method,final.disposalTaxLots[0].realizedPnl],['CDS_DELIVERY','-45']);
    else {
      const lotId=JSON.stringify(['d','DELIVERED_BOND']);
      assert.deepEqual([final.openTaxLots[0].lotId,final.openTaxLots[0].buyEventId,final.openTaxLots[0].remainingCleanCostBasis],[lotId,'d','35']);
      en.apply(ev('sell-received','SELL',pay,{instrumentId:'B',quantity:'1',price:'37',settlementDate:pay}));
      const sold=b(en,pay,'0','37').disposalTaxLots[0];
      assert.deepEqual([sold.lotId,sold.buyEventId,sold.realizedPnl],[lotId,'d','2']);
    }
    assert.ok(final.lotReconciliation[0].reconciled);
  }
});
test('scheduled premium resets and default stub preserve earlier unpaid premium and explicit zero losses',()=>{
  const a='2025-05-09',two={...t,fixedRecovery:'1',periods:[{start,end:a,paymentDate:pay},{start:a,end:scheduled,paymentDate:pay}]};
  const c=ev('reset','CDS_PREMIUM_RESET',a,{...id,periodEnd:a}),en=new AccountingEngine([instrument(two)]);en.replay([cap,o]);
  assert.equal(b(en,'2025-05-05').accounting[0].accruedIncome,'-0.04');
  assert.throws(()=>b(en,trigger),/premium reset/);assert.throws(()=>en.apply({...c,periodEnd:start}),/scheduled/);en.apply(c);
  assert.throws(()=>en.apply({...credit,creditEventType:'BANKRUPTCY'}));assert.throws(()=>en.apply({...credit,referencePrice:'30'}));
  en.apply(credit);assert.deepEqual(b(en,trigger).otcLots![0].claims.map(r=>[r.kind,r.remainingSignedUsd,r.status]),[['CREDIT_PREMIUM','-0.08','OPEN'],['CREDIT_PREMIUM','-0.02','OPEN'],['CREDIT_LOSS','0','NO_CASH_DUE']]);
  const noDefault=new AccountingEngine([instrument(two)]);noDefault.replay([cap,o,c,ev('last','CDS_PREMIUM_RESET',scheduled,{...id,periodEnd:scheduled})]);
  assert.equal(b(noDefault,scheduled).otcLots![0].credit!.status,'EXPIRED');
  const {fixedRecovery,...plain}=t,auctionTerms={...plain,settlementMode:'AUCTION_CASH' as const},auctionBook=new AccountingEngine([instrument(auctionTerms)]);
  auctionBook.replay([cap,o]);const fix=ev('auction','CDS_AUCTION',auction,{...id,auctionPrice:'1.1',fixingSourceId:'s'});
  assert.throws(()=>auctionBook.apply(fix),/prior/);auctionBook.apply(credit);assert.throws(()=>auctionBook.apply(fix),/exceeds/);
  assert.throws(()=>b(auctionBook,'2025-06-04'),/auction fixing/);
});
test('contractual physical settlement validates debt face, ownership, funding, source, identity and pending obligation marks atomically',()=>{
  const {fixedRecovery,...plain}=t,terms:CdsTerms={...plain,settlementMode:'PHYSICAL_BOND',deliverableInstrumentId:'B'},ci=instrument(terms);
  const x={...credit,referencePrice:'0'},deliver=ev('d','CDS_PHYSICAL_SETTLE',pay,{...id,referencePrice:'0',fixingSourceId:'s'});
  assert.throws(()=>new AccountingEngine([ci,{...bond,accretionMethod:'EFFECTIVE_INTEREST'}]),/discount-debt term/);
  const invalidEir={...bond,effectiveInterest:{profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1'}} as Instrument;
  assert.throws(()=>new AccountingEngine([ci,invalidEir]),/Unsupported effective-interest terms/);
  const eir:Instrument={...bond,dayCount:'ACT/365F',issueDate:'2025-10-01',couponRate:'0.02',effectiveInterest:{
    profile:'EFFECTIVE_ANNUAL_ACT365F_USD_V1',cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',
    cohortQuantityPolicy:'HIGH_PRECISION_PROPORTIONAL_COHORTS_V1',recognitionDates:['2026-10-01','2027-10-01']}};
  const eirBook=new AccountingEngine([ci,eir]);eirBook.apply(cap);
  assert.throws(()=>eirBook.apply(o),/deliverable bond/);
  for(const bad of [undefined,{...bond,faceValue:undefined},{...bond,couponRate:'0.02'}]){
    const a=new AccountingEngine(bad?[ci,bad]:[ci]);a.apply(cap);assert.throws(()=>a.apply(o),/deliverable bond/);
  }
  for(const bad of [{...t,periods:[{start:trigger,end:scheduled,paymentDate:pay}]},{...t,fixedRecovery:'1.2'},{...t,protectionPaymentDate:start}])assert.throws(()=>new AccountingEngine([instrument(bad)]));
  const f=new AccountingEngine([ci,{...bond,faceValue:'3'}]);f.replay([cap,o]);assert.throws(()=>f.apply(x),/representable/);
  const seller=new AccountingEngine([ci,bond]);seller.replay([{...cap,amount:'99'},{...o,side:'SHORT'},x]);const snapshot=structuredClone(seller.states);
  const cashLine=b(seller,trigger,'0','20').accounting[0];assert.deepEqual([cashLine.payable,cashLine.receivable],['100','20.1']);
  assert.throws(()=>b(seller,trigger,'0','-3'),/Negative/);assert.throws(()=>reportBundle(seller.states.values(),seller.instruments,seller.modules,{},trigger));
  assert.throws(()=>seller.apply({...deliver,effectiveDate:auction}));assert.throws(()=>seller.apply(deliver),/gross USD/);assert.deepEqual(seller.states,snapshot);
  seller.apply(ev(JSON.stringify(['d','DELIVERED_BOND']),'DEPOSIT',pay,{amount:'1'}));assert.throws(()=>seller.apply(deliver),/collision/);
  const buyer=new AccountingEngine([ci,bond]);buyer.replay([cap,o,x]);const clean=b(buyer,trigger,'0','20').accounting[0];assert.deepEqual([clean.receivable,clean.payable],['100','20.1']);
  assert.throws(()=>buyer.apply(deliver),/named bond/);assert.throws(()=>buyer.apply({...deliver,bondLotId:'absent'}));assert.throws(()=>buyer.apply({...deliver,effectiveDate:bond.maturityDate!,recordedAt:bond.maturityDate+'T00:00:00Z'}),/matured/);
  assert.throws(()=>buyer.apply(cash('credit','PHYSICAL_PAR','100')));
});
test('legacy optional lot fee fields, reservations and historical ID collision checks apply to physical delivery',async()=>{
  const {fixedRecovery,...plain}=t,ci=instrument({...plain,settlementMode:'PHYSICAL_BOND',deliverableInstrumentId:'B'});
  const opening=ev('b','BUY',start,{instrumentId:'B',quantity:'2',price:'80',settlementDate:start});
  const triggerRow={...credit,referencePrice:'40'},delivery=ev('d','CDS_PHYSICAL_SETTLE',pay,{...id,referencePrice:'35',fixingSourceId:'s',bondLotId:'b'});
  const en=new AccountingEngine([ci,bond]);en.replay([cap,opening,o,triggerRow]);assert.throws(()=>en.apply(delivery),/named bond/);
  en.apply(ev('bs','SETTLE',pay,{tradeId:'b'}));
  const state=en.states.get('P')!,lot=state.positions.get('B')!.lots[0];
  state.encumbered=new Map([['B','unreleased']]);assert.throws(()=>en.apply(delivery),/named bond/);
  state.encumbered.clear();Reflect.deleteProperty(lot,'acquisitionFees');delete lot.remainingAcquisitionFees;
  en.apply(delivery);const b0=b(en,pay,'0','35');assert.deepEqual([b0.openTaxLots[0].remainingQuantity,b0.disposalTaxLots[0].acquisitionFees],['1','0']);
  const sell=ev('d','CDS_PHYSICAL_SETTLE',pay,{...id,referencePrice:'35',fixingSourceId:'s'}),collision=ev(JSON.stringify(['d','DELIVERED_BOND']),'DEPOSIT',start,{amount:'1'});
  const seq=[cap,collision,{...o,side:'SHORT' as const},triggerRow,sell];const {createHistoricalCursor,HistoricalReplayCache}=await import('../src/core/engine.js');
  assert.throws(()=>new AccountingEngine([ci,bond]).replay(seq),/collision/);
  const history=createHistoricalCursor([ci,bond],seq,{}, {},()=>{});assert.throws(()=>history.advanceThrough(pay),/collision/);
  const cache=new HistoricalReplayCache(),first=cache.begin([ci,bond],seq,{}, {},()=>{});first.cursor.advanceThrough(start);first.capture(4,1000000,start);first.commit();
  const warmed=cache.begin([ci,bond],seq,{}, {},()=>{});warmed.restoreThrough(start);assert.throws(()=>warmed.cursor.advanceThrough(pay),/collision/);
  const seller=new AccountingEngine([ci,bond]);seller.replay([cap,opening,ev('bs','SETTLE',start,{tradeId:'b'}),{...o,side:'SHORT'},triggerRow]);
  // Imported positions can retain reserved lot IDs after the units were disposed.
  seller.states.get('P')!.positions.get('B')!.corporateLotIds=new Set([JSON.stringify(['d','DELIVERED_BOND'])]);
  assert.throws(()=>seller.apply(sell),/collision/);
});

test('a received bond can satisfy a separate physical CDS while retaining its acquisition event',()=>{
  const {fixedRecovery,...plain}=t,ci=instrument({...plain,settlementMode:'PHYSICAL_BOND',deliverableInstrumentId:'B'});
  const engine=new AccountingEngine([ci,bond]),received=JSON.stringify(['receive','DELIVERED_BOND']);
  engine.replay([cap,o,{...o,id:'written',side:'SHORT'}, {...credit,referencePrice:'40'},
    {...credit,id:'written-trigger',otcLotId:'written',referencePrice:'40'},
    ev('receive','CDS_PHYSICAL_SETTLE',pay,{instrumentId:'CD',otcLotId:'written',referencePrice:'35',fixingSourceId:'closing'}),
    ev('deliver','CDS_PHYSICAL_SETTLE',pay,{...id,bondLotId:received,referencePrice:'35',fixingSourceId:'closing'})]);
  const v=b(engine,pay,'0','35');
  assert.deepEqual([v.openTaxLots.length,v.disposalTaxLots[0].lotId,v.disposalTaxLots[0].buyEventId,v.disposalTaxLots[0].saleEventId],[0,received,'receive','deliver']);
  assert.deepEqual([v.accounting[0].cash,v.accounting[0].nav],['1000','1000']);
});

test('credit settlement honors a registered pooled book and rejects unrelated option instructions atomically',()=>{
  const cashBook=new AccountingEngine([instrument(t),bond],{pooledAverageCostBooks:{P:['B']}});
  cashBook.replay([cap,o]);const before=structuredClone(cashBook.states);
  assert.throws(()=>cashBook.apply(ev('not-cap','CAPLET_FIX',trigger,{...id,benchmarkRate:'0.03',fixingSourceId:'source'})),/rate option profile required/);
  assert.deepEqual(cashBook.states,before);
  cashBook.apply(credit);
  assert.equal(b(cashBook,trigger).accounting[0].receivable,'60');
  const {fixedRecovery,...terms}=t;
  const physical=new AccountingEngine([instrument({...terms,settlementMode:'PHYSICAL_BOND',deliverableInstrumentId:'B'}),bond],{pooledAverageCostBooks:{P:['B']}});
  physical.replay([cap,o,{...credit,referencePrice:'40'}]);
  const pending=structuredClone(physical.states);
  assert.throws(()=>physical.apply(ev('deliver','CDS_PHYSICAL_SETTLE',pay,{...id,referencePrice:'35',fixingSourceId:'source',bondLotId:'lot'})),/named-lot basis policy/);
  assert.deepEqual(physical.states,pending);
});
