import {absBuckets,type AbsStatement,type AbsClassLine} from '../src/instruments/abs-class.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountingService} from '../src/api/service.js';
import {EventStore} from '../src/api/store.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import {AccountingEngine} from '../src/core/engine.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {eventSchema,instrumentSchema} from '../src/api/schemas.js';
import {reportBundle} from '../src/reports/bundle.js';
import {ledgerHistory} from '../src/reports/ledger-history.js';

function event(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,portfolioId:'P',effectiveDate:date,recordedAt:date+'T12:00:00Z',...fields};
}
function facility(id:string,start:string,limit:string):Instrument {
  return {id,name:'USD facility',assetClass:'loan',currency:'USD',issueDate:start,maturityDate:'2026-01-01',
    loanTerms:{facilityKind:'REVOLVER',committedAmount:limit,dayCount:'ACT/360',rateKind:'FIXED',fixedRate:'0',commitmentFeeRate:'0',
      upfrontFeePolicy:'EXPLICIT_EARNED_AND_BASIS_DISCOUNT',undrawnValuation:'ZERO_UNDRAWN',recognition:'EXPLICIT_PERIOD_ACCRUAL',pikAvailability:'USES_REVOLVER_LIMIT'}};
}
function observe(assets:Instrument[],events:AccountingEvent[],date:string,prices:Record<string,string>,includeFinancing=false) {
  for(const i of assets)instrumentSchema.parse(i);
  for(const e of events)eventSchema.parse(e);
  const engine=new AccountingEngine(assets,{financingAudit:includeFinancing});
  engine.replay(events,{asOf:date});
  return reportBundle(engine.states.values(),engine.instruments,engine.modules,prices,date,{includeFinancing});
}
test('loan upfront fee and discount coexist with an NDF fixing, payment and native principal repayment',()=>{
  const deposit='2025-10-08',start='2025-10-09',fix='2025-10-16',end='2025-10-17';
  const assets:Instrument[]=[facility('L',start,'200'),{id:'X',name:'EUR NDF',assetClass:'fx-forward',currency:'USD',issueDate:start,maturityDate:end,
    otcTerms:{profile:'USD_SETTLED_NDF_V1',referenceCurrency:'EUR',settlementCurrency:'USD',referenceNotional:'1000',strikeRate:'1.25',
      quoteOrientation:'USD_PER_REFERENCE',fixingDate:fix,paymentDate:end}}];
  const events=[
    event('capital','DEPOSIT',deposit,{amount:'1000'}),
    event('facility','LOAN_OPEN',start,{instrumentId:'L'}),
    event('draw','LOAN_DRAW',start,{instrumentId:'L',quantity:'200',earnedFee:'2',discountFee:'10',confirmedCash:'188'}),
    event('ndf','OTC_OPEN',start,{instrumentId:'X',quantity:'1',side:'LONG'}),
    event('fix','NDF_FIX',fix,{instrumentId:'X',otcLotId:'ndf',fixingRate:'1.5',fixingSourceId:'confirmed'}),
    event('paid','OTC_PAYMENT',end,{instrumentId:'X',otcLotId:'ndf',obligationId:JSON.stringify(['ndf','fix','NDF']),amount:'250'}),
    event('accrue','LOAN_ACCRUE',end,{instrumentId:'L',confirmedInterest:'0',confirmedCommitmentFee:'0'}),
    event('repaid','LOAN_REPAY',end,{instrumentId:'L',quantity:'200',confirmedCash:'200'})];
  const opening=observe(assets,events,start,{L:'100',X:'0'}).accounting[0];
  assert.deepEqual([opening.cash,opening.costBasis,opening.marketValue,opening.income,opening.unrealizedPnl,opening.nav],['812','190','200','2','10','1012']);
  const fixed=observe(assets,events,fix,{L:'100'}).accounting[0];
  assert.deepEqual([fixed.cash,fixed.receivable,fixed.nav],['812','250','1262']);
  const terminal=observe(assets,events,end,{}),r=terminal.accounting[0];
  assert.deepEqual([r.cash,r.receivable,r.marketValue,r.income,r.realizedPnl,r.nav],['1262','0','0','2','260','1262']);
  assert.equal(terminal.disposalTaxLots.find(l=>l.instrumentId==='L')?.realizedPnl,'10');
  const history=ledgerHistory(assets,events,{flowTiming:'end-of-day',checkpoints:[{date:deposit,prices:{}},{date:end,prices:{}}]});
  assert.equal(history.timeWeightedReturn,'0.262');
});
test('workout successor shares retain USD local cost and both ancestries after a native split, sale and custody restrictions',()=>{
  const date=(n:number)=>'2025-01-0'+n;
  const source=facility('L',date(1),'100');
  source.creditTerms={profile:'CONFIRMED_USD_LENDER_WORKOUT_V1',impairmentPolicy:'DIRECT_CLEAN_BASIS_WRITE_DOWN',retainedRightsValuation:'ZERO_UNTIL_CONFIRMED_RECOVERY'};
  const shares:Instrument={id:'S',name:'Successor ordinary shares',assetClass:'equity',currency:'USD',securityCashPolicy:'SECURITY_CASH_MINOR_V1'};
  const other:Instrument={id:'B',name:'Borrowed shares',assetClass:'equity',currency:'USD'};
  const assets=[source,shares,other];
  const oldDraw='draw',originalEquity=JSON.stringify(['LOAN_EXCHANGE','x','L',oldDraw,'S']);
  const successor=JSON.stringify(['split',originalEquity]);
  const events=[
    event('capital','DEPOSIT',date(1),{amount:'1000'}),
    event('facility','LOAN_OPEN',date(1),{instrumentId:'L'}),
    event(oldDraw,'LOAN_DRAW',date(1),{instrumentId:'L',quantity:'100',confirmedCash:'100',discountFee:'0',earnedFee:'0'}),
    event('stop','LOAN_NONACCRUAL',date(1),{instrumentId:'L'}),
    event('x','LOAN_EXCHANGE',date(3),{instrumentId:'L',confirmedCash:'0',confirmedTotalFairValue:'60',residualElection:'RELEASE_RIGHTS',
      cashAllocations:[],exchangeLegs:[{kind:'NATIVE_USD_EQUITY',targetInstrumentId:'S',quantity:'2',unitFairPrice:'30',fairValue:'60',
        allocations:[{sourceLotId:oldDraw,quantity:'2',fairValue:'60'}]}]}),
    event('registered','SECURITY_ACTION',date(4),{instrumentId:'S',action:{kind:'REGISTER',registeredQuantity:'2',exDate:date(4),deliveryDate:date(5)}}),
    event('split','SECURITY_ACTION',date(5),{instrumentId:'S',declarationId:'registered',action:{kind:'SPLIT',ratio:'1.5',cilPrice:'20'}})];
  const sale=(id:string,n:number,q:string)=>event(id,'SELL',date(n),{instrumentId:'S',quantity:q,price:'22',settlementDate:date(n),disposalMethod:'SPECIFIC',lotSelections:[{lotId:successor,quantity:q}]});
  const settle=(id:string,n:number)=>event(id+'-settled','SETTLE',date(n),{tradeId:id});
  for(const variant of ['free','loaned','posted'] as const){
    const engine=new AccountingEngine(assets,{financingAudit:variant!=='free'});
    const trace=events.slice(0,5);
    const apply=(event:AccountingEvent)=>{eventSchema.parse(event);engine.apply(event);trace.push(event);};
    const portfolio=()=>engine.states.get('P')!;
    const view=(n:number,price:string)=>reportBundle(engine.states.values(),engine.instruments,engine.modules,{S:price,B:'10'},date(n),{includeFinancing:variant!=='free'});
    engine.replay(events.slice(0,5));
    const predecessor=portfolio().positions.get('S')!.lots[0];
    assert.deepEqual([predecessor.id,predecessor.acquiredDate,predecessor.cost,predecessor.localCost,predecessor.localOriginalCost,predecessor.localAccruedCost,
      predecessor.localOriginalAccruedCost,predecessor.localAcquisitionFees,predecessor.localRemainingAcquisitionFees,predecessor.acquisitionFxRate],
        [originalEquity,date(3),'60','60','60','0','0','0','0','1']);
    const journal=portfolio().journals.filter(l=>l.eventId==='x').map(l=>[l.instrumentId,l.account,l.debit,l.credit]);
    assert.ok(journal.some(r=>r.join('|')==='L|investments|0|100'));
    assert.ok(journal.some(r=>r.join('|')==='L|realized_pnl|40|0'));
    assert.ok(journal.some(r=>r.join('|')==='S|investments|60|0'));
    apply(events[5]);apply(events[6]);
    const lot=portfolio().positions.get('S')!.lots[0];
    assert.deepEqual([lot.id,lot.sourceLotId,lot.acquisitionId,lot.acquiredDate,lot.sourceAcquiredDate,lot.cost,lot.localCost,lot.acquisitionFees,lot.remainingAcquisitionFees],
      [successor,originalEquity,originalEquity,date(3),date(3),'60','60','0','0']);
    assert.deepEqual(lot.exchangeLineage,{exchangeEventId:'x',sourceInstrumentId:'L',sourceLotId:oldDraw,targetInstrumentId:'S'});
    const splitView=view(5,'20');assert.equal(splitView.accounting[0].nav,'960');
    const reported=splitView.openTaxLots.find(l=>l.instrumentId==='S')!;
    assert.deepEqual([reported.lotId,reported.sourceLotId,reported.acquisitionId,reported.exchangeSourceLotId,reported.exchangeEventId,reported.targetInstrumentId],
      [successor,originalEquity,originalEquity,'draw','x','S']);
    const beforeSale='2025-01-06',custody={instrumentId:'S',contractId:'loaned',allocationId:'owned',settlementDate:beforeSale,quantity:'2'};
    if(variant==='loaned')apply(event('lend','LEND_OPEN',beforeSale,{...custody,counterpartyId:'bank',fundingProfile:'PREFUNDED_ONLY',lotId:successor}));
    if(variant==='posted'){
      apply(event('borrow','BORROW_OPEN',beforeSale,{instrumentId:'B',contractId:'borrowed',allocationId:'borrowedShares',settlementDate:beforeSale,quantity:'1',counterpartyId:'bank',fundingProfile:'PREFUNDED_ONLY'}));
      apply(event('pledge','SECURITY_COLLATERAL_POST',beforeSale,{instrumentId:'B',contractId:'borrowed',allocationId:'eligible',settlementDate:beforeSale,
        collateralInstrumentId:'S',lotId:successor,quantity:'2',haircut:'0.1'}));
    }
    apply(sale('first',6,'1'));apply(settle('first',6));
    const mid=view(6,'22'),r=mid.accounting[0];
    assert.deepEqual([r.cash,r.costBasis,r.realizedPnl,r.unrealizedPnl,r.nav],['922','40','-38','4','966']);
    const first=mid.disposalTaxLots.find(r=>r.saleEventId==='first')!;
    assert.deepEqual([first.cost,first.proceeds,first.realizedPnl,first.acquisitionFees],['20','22','2','0']);
    if(variant!=='free'){
      const saved=structuredClone(portfolio());
      assert.throws(()=>apply(sale('over-reserved',6,'1')),/loaned|pledged/);
      assert.deepEqual(portfolio(),saved);
      if(variant==='loaned')apply(event('returned','LEND_RETURN',date(7),{...custody,settlementDate:date(7)}));
      else apply(event('released','SECURITY_COLLATERAL_RETURN',date(7),{instrumentId:'B',contractId:'borrowed',allocationId:'eligible',settlementDate:date(7),quantity:'2'}));
    }
    apply(sale('final',7,'2'));apply(settle('final',7));
    const final=view(7,'22'),end=final.accounting[0];assert.deepEqual([end.cash,end.realizedPnl,end.nav],['966','-34','966']);
    assert.deepEqual(final.disposalTaxLots.filter(r=>['first','final'].includes(r.saleEventId)).map(r=>[r.cost,r.proceeds,r.realizedPnl]),[['20','22','2'],['40','44','4']]);
    const update={...events[2],id:'draw-corrected',supersedes:oldDraw,recordedAt:'2025-01-22T12:00:00Z',discountFee:'5',confirmedCash:'95'};
    engine.replay([...trace,update]);
    const corrected=view(7,'22'),correctedLot=JSON.stringify(['split',JSON.stringify(['LOAN_EXCHANGE','x','L','draw-corrected','S'])]);
    assert.deepEqual([corrected.accounting[0].cash,corrected.accounting[0].realizedPnl,corrected.accounting[0].nav],['971','-29','971']);
    assert.deepEqual(corrected.disposalTaxLots.filter(r=>['first','final'].includes(r.saleEventId)).map(r=>r.lotId),[correctedLot,correctedLot]);
  }
  {
    const e=new AccountingEngine(assets,{pooledAverageCostBooks:{P:['S']}});
    e.replay(events.slice(0,5));assert.equal(e.states.get('P')!.positions.get('S')!.lots[0].localCost,'60');
    assert.equal(e.states.get('P')!.basisAdjustments!.filter(r=>r.eventId==='x').length,0);
    const originalBuy=event('existing','BUY',date(1),{instrumentId:'S',quantity:'2',price:'10',fee:'2',settlementDate:date(1)});
    e.replay([...events.slice(0,4),originalBuy,settle('existing',1),events[4]]);
    const locked=new AccountingEngine(assets);locked.replay([...events.slice(0,4),originalBuy,settle('existing',1),
      event('early-register','SECURITY_ACTION',date(2),{instrumentId:'S',action:{kind:'REGISTER',registeredQuantity:'2',exDate:date(4),deliveryDate:date(5)}})]);
    const lockedBefore=structuredClone(locked.states);assert.throws(()=>locked.apply(events[4]),/locked successor register/);assert.deepEqual(locked.states,lockedBefore);
    const right:Instrument={...shares,rightsTerms:{parentInstrumentId:'parent',expiryDate:date(7),rightsPerShare:'3',transferability:'NONTRANSFERABLE'}};
    const rightsBook=new AccountingEngine([source,{...shares,id:'parent'},right]);rightsBook.replay(events.slice(0,4));
    const rightsBefore=structuredClone(rightsBook.states);assert.throws(()=>rightsBook.apply(events[4]),/requires USD native shares/);assert.deepEqual(rightsBook.states,rightsBefore);
    const [original,newShares]=e.states.get('P')!.positions.get('S')!.lots;
    assert.deepEqual([original.cost,original.localCost,original.acquisitionFees,newShares.originalCost,newShares.cost,newShares.localCost,newShares.acquisitionFees],
      ['40','40','2','60','40','40','0']);
    const adjustment=e.states.get('P')!.basisAdjustments!.filter(r=>r.eventId==='x');
    assert.deepEqual(adjustment.map(l=>[l.oldCost,l.newCost,l.localOldCost,l.localNewCost,l.localAdjustment]),[['20','40','20','40','20'],['60','40','60','40','-20']]);
    e.apply({...events[5],action:{kind:'REGISTER',registeredQuantity:'4',exDate:date(4),deliveryDate:date(5)}});e.apply(events[6]);
    e.apply(event('pool-sale','SELL',date(6),{instrumentId:'S',quantity:'1.5',price:'22',settlementDate:date(6)}));e.apply(settle('pool-sale',6));
    const r=reportBundle(e.states.values(),e.instruments,e.modules,{S:'22'},date(6)).accounting[0];
    assert.deepEqual([r.cash,r.costBasis,r.marketValue,r.fees,r.realizedPnl,r.nav],['911','60','99','2','-27','1010']);
    const p=e.states.get('P')!.positions.get('S')!;
    assert.deepEqual(p.lots.map(l=>[l.quantity,l.cost,l.localCost,l.remainingAcquisitionFees]),[['1.5','20','20','1'],['3','40','40','0']]);
  }
  {
    const dir=mkdtempSync(join(tmpdir(),'loan-action-')),path=join(dir,'mixed.sqlite');
    let store=new EventStore(path),service=new AccountingService(store);
    const before='2025-01-10T23:00:00Z',afterQuote='2025-01-21T23:00:00Z',afterDraw='2025-01-23T23:00:00Z';
    const observation={id:'original-price',kind:'PRICE',key:'L',source:'custodian',currency:'USD',convention:'PER_100_FACE',value:'100',
      observedAt:date(2)+'T12:00:00Z',recordedAt:date(2)+'T13:00:00Z'};
    const resolved=(knownAt:string)=>store.resolveMarketData({source:'custodian',asOf:date(2),knownAt,keys:['L'],maxAgeDays:0}).prices;
    const get=(n:number,knownAt:string,prices:Record<string,string>)=>JSON.parse(service.reportJson('bundle',{asOf:date(n),knownAt,prices,includeJournals:true}));
    function assertViews(){
      assert.equal(get(2,before,resolved(before)).accounting[0].nav,'1000');
      assert.equal(get(2,afterQuote,resolved(afterQuote)).accounting[0].nav,'995');
      assert.equal(get(7,before,{}).accounting[0].nav,'966');assert.equal(get(7,afterQuote,{}).accounting[0].nav,'966');
      const revised=get(7,afterDraw,{}),r=revised.accounting[0];
      assert.deepEqual([r.cash,r.nav,r.realizedPnl],['971','971','-29']);
      const oldLot=JSON.stringify(['LOAN_EXCHANGE','x','L','draw-corrected','S']),newLot=JSON.stringify(['split',oldLot]);
      const rows=revised.disposalTaxLots.filter((r:{saleEventId:string})=>r.saleEventId==='first'||r.saleEventId==='final');
      assert.deepEqual(rows.map((r:{lotId:string;acquisitionId:string;sourceLotId:string;exchangeLineage:{sourceLotId:string}})=>[r.lotId,r.acquisitionId,r.sourceLotId,r.exchangeLineage.sourceLotId]),
        [[newLot,oldLot,oldLot,'draw-corrected'],[newLot,oldLot,oldLot,'draw-corrected']]);
      const history=JSON.parse(service.ledgerHistoryJson({knownAt:afterQuote,flowTiming:'end-of-day',checkpoints:[{date:date(1),prices:{L:'100'}},
        {date:date(2),prices:resolved(afterQuote)},{date:date(7),prices:{}}]}));
      assert.equal(history.timeWeightedReturn,'-0.034');
    }
    try{
      store.appendInstruments(assets);service.appendEvents([...events,sale('first',6,'1'),settle('first',6),sale('final',7,'2'),settle('final',7)]);
      store.appendMarketObservations([observation,{...observation,id:'revised-price',value:'95',supersedes:observation.id,recordedAt:'2025-01-20T12:00:00Z'}]);
      const update={...events[2],id:'draw-corrected',supersedes:oldDraw,recordedAt:'2025-01-22T12:00:00Z',discountFee:'5',confirmedCash:'95'};
      const revision=store.revisionToken(),snapshot=get(7,afterQuote,{});
      assert.throws(()=>service.appendEvents([{...update,confirmedCash:'96'}]));assert.equal(store.revisionToken(),revision);assert.deepEqual(get(7,afterQuote,{}),snapshot);
      service.appendEvents([update]);assertViews();
      store.close();store=new EventStore(path);service=new AccountingService(store);assertViews();
    }finally{store.close();rmSync(dir,{recursive:true,force:true});}
  }
});

test('secured reverse repo and agency remittance recognize separate receivables and settle against the same cash',()=>{
  const submitted='2025-03-03',start='2025-03-04',record='2025-03-10',mid='2025-03-14',end='2025-03-24';
  const assets:Instrument[]=[{id:'A',name:'Eligible collateral',currency:'USD',assetClass:'equity'},
    {id:'R',name:'Secured reverse repo',assetClass:'repo',repoProfile:'SECURED_REPO_ACT_360_V1',repoSide:'LEND',currency:'USD',
      principal:'900',fixedRate:'0.036',issueDate:start,maturityDate:end,collateralInstrumentId:'A',collateralQuantity:'100'},
    {id:'M',name:'Agency pass-through',assetClass:'agency-mbs',currency:'USD',structuredTerms:{profile:'AGENCY_MONTHLY_FACTOR_V1',
      originalIssueFace:'100',openingFactor:'1',openingDate:submitted,accruedQuoteKey:'accrued-M',annualCoupon:'0.12',lag:'55_DAY',
      periods:[{periodId:'march',recordDate:record,effectDate:mid,dueDate:end,startFactorMonth:'2025-02',endFactorMonth:'2025-03'}]}}];
  const events=[event('capital','DEPOSIT',submitted,{amount:'2000'}),
    event('certificate','STRUCTURED_BUY',submitted,{instrumentId:'M',quantity:'100',price:'100',settlementAccrued:'0',confirmedCash:'100'}),
    event('reverse','REPO_FINANCE_OPEN',start,{instrumentId:'R',contractId:'contract',allocationId:'collateral',counterpartyId:'bank',haircut:'0.1',
      settlementDate:start,fundingProfile:'PREFUNDED_ONLY',settlementProfile:'GROSS_V1'}),
    event('reg','STRUCTURED_REGISTER',record,{instrumentId:'M',periodId:'march',registeredQuantity:'100'}),
    event('statement','STRUCTURED_NOTICE',record,{instrumentId:'M',periodId:'march',statementId:'issuer',evidenceHash:'a'.repeat(64),openingFactor:'1',
      endingFactor:'0.9',startFactorMonth:'2025-02',endFactorMonth:'2025-03',scheduledPrincipal:'5',prepaidPrincipal:'5',declaredInterest:'1'}),
    event('entitlement','STRUCTURED_EFFECT',mid,{instrumentId:'M',periodId:'march',noticeId:'statement',registerId:'reg',confirmedPrincipal:'10',confirmedInterest:'1'}),
    event('repurchase','REPO_TERMINATE',end,{instrumentId:'R',contractId:'contract',settlementDate:end,settlementProfile:'GROSS_V1',amount:'901.8'}),
    event('remittance','STRUCTURED_RECEIPT',end,{instrumentId:'M',periodId:'march',effectId:'entitlement',confirmedCash:'11'})];
  const prices={A:'10',M:'100','accrued-M':'0'};
  const opening=observe(assets,events,start,prices,true).accounting[0];
  assert.deepEqual([opening.cash,opening.receivable,opening.marketValue,opening.nav],['1000','900','100','2000']);
  const effected=observe(assets,events,mid,prices,true).accounting[0];
  assert.deepEqual([effected.cash,effected.receivable,effected.marketValue,effected.nav],['1000','911.9','90','2001.9']);
  const terminal=observe(assets,events,end,prices,true),r=terminal.accounting[0];
  assert.deepEqual([r.cash,r.receivable,r.marketValue,r.costBasis,r.income,r.realizedPnl,r.nav],['1912.8','0','90','90','2.8','0','2002.8']);
  assert.equal(r.financing!.reconciliation!.navCapitalPlusPnl.residual,'0');
  assert.deepEqual(terminal.openTaxLots.map(l=>l.instrumentId),['M']);
  const history=ledgerHistory(assets,events,{flowTiming:'end-of-day',checkpoints:[{date:submitted,prices},{date:end,prices}]});
  assert.equal(history.timeWeightedReturn,'0.0014');
});


test('a real USD bond accrued identity and the agency ex-claim quote cannot name the same observation',()=>{
  const bond:Instrument={id:'B',assetClass:'bond',name:'USD nominal bond',currency:'USD',faceValue:'100',couponRate:'0',couponFrequency:2,dayCount:'ACT/365',issueDate:'2025-01-01',maturityDate:'2026-01-01'};
  const agency:Instrument={id:'A',name:'Agency',assetClass:'agency-mbs',currency:'USD',structuredTerms:{profile:'AGENCY_MONTHLY_FACTOR_V1',originalIssueFace:'100',openingFactor:'1',
    openingDate:'2025-03-01',accruedQuoteKey:'ACCRUED:B',annualCoupon:'0',lag:'55_DAY',periods:[{periodId:'p',recordDate:'2025-03-02',effectDate:'2025-03-20',
      dueDate:'2025-03-25',startFactorMonth:'2025-02',endFactorMonth:'2025-03'}]}};
  for(const instruments of [[bond,agency],[agency,bond]]){
    assert.throws(()=>new AccountingEngine(instruments),/collid|incompatible/);
    const store=new EventStore(':memory:');try{
      store.appendInstruments(instruments.slice(0,1));const old=store.revisionToken();assert.throws(()=>store.appendInstruments(instruments.slice(1)),/collid|incompatible/);assert.equal(store.revisionToken(),old);
    }finally{store.close();}
  }
});

test('Mercedes February 2024 A-2A and Argentina 1% 2029 share an account through issuer interest and the first sovereign installment',()=>{
  const fixedDates=Array.from({length:10},(_,k)=>String(2025+Math.floor(k/2))+(k%2?'-07-09':'-01-09'));
  const sovereign:Instrument={id:'ARG',name:'Republic of Argentina 1% 2029',currency:'USD',assetClass:'bond',faceValue:'1000',couponRate:'0.01',
    couponFrequency:2,dayCount:'30/360',issueDate:'2024-01-09',maturityDate:'2029-07-09',nominalDebtTerms:{profile:'USD_SCHEDULED_PRINCIPAL_NOMINAL_COST_V1',
      cashPolicy:'MINOR_UNIT_COMPONENTS_HALF_EVEN_V1',sourceId:'SEC-2020-ARG-99.7',aggregation:'SINGLE_REGISTERED_ACCOUNT_V1',
      principalSchedulePolicy:'CONFIRMED_FACE_AFTER_ISSUER_ROUNDING_V1',denomination:{minimumOriginalPrincipal:'1',originalPrincipalIncrement:'1'},
      installments:fixedDates.map((date,k)=>({date,recordDate:date.slice(0,8)+'08',paymentDate:date,remainingPrincipalPerUnit:String(900-k*100)}))}};
  const start='2024-01-09',issue='2024-01-24',record='2024-02-14',effect='2024-02-15',installment='2025-01-09';
  const note:Instrument={id:'A2A',assetClass:'abs-class',currency:'USD',name:'Mercedes A-2A',absTerms:{profile:'DECLARED_USD_ABS_CLASS_V1',trustId:'MB2024-1',classId:'A-2A',
    originalIssueFace:'244500000',openingClassBalance:'244500000',openingDate:issue,displayedFactorScale:6,accruedQuoteKey:'A2A-accrued',
    periods:[{periodId:'Feb',recordDate:record,effectDate:effect,dueDate:effect}]}};
  function row(classId:string,originalClassFace:string,closingClassBalance:string,classPrincipal:string,classInterest:string,displayedFactor:string):AbsClassLine{
    return {classId,originalClassFace,openingClassBalance:originalClassFace,closingClassBalance,classPrincipal,classInterest,displayedFactor,displayedFactorScale:6};
  }
  const amounts=['2432431.41','0','3183923.08','0','0','90199458.36','0','0','17105241.01'];
  const statement:AbsStatement={trustId:'MB2024-1',totalAvailableFunds:'112921053.86',dispositions:absBuckets.map((bucket,k)=>({ordinal:k+1,bucket,amount:amounts[k]})),
    classes:[row('A-1','295700000','205500541.64','90199458.36','0','0.694963'),row('A-2A','244500000','244500000','0','721682.50','1'),
      row('A-2B','244500000','244500000','0','853904.30','1'),row('A-3','476600000','476600000','0','1334480','1'),row('A-4','98010000','98010000','0','273856.28','1')]};
  const events=[event('fund','DEPOSIT',start,{amount:'10000'}),
    event('sovereign','BUY',start,{instrumentId:'ARG',quantity:'1',price:'100',settlementDate:start,fee:'0',confirmedCleanAmount:'1000',confirmedAccruedAmount:'0',confirmedInvoiceAmount:'1000'}),
    event('abs','STRUCTURED_BUY',issue,{instrumentId:'A2A',quantity:'2445',price:'100',settlementAccrued:'0',confirmedCash:'2445'}),
    event('reg','STRUCTURED_REGISTER',record,{instrumentId:'A2A',periodId:'Feb',registeredQuantity:'2445'}),
    event('notice','ABS_NOTICE',record,{instrumentId:'A2A',periodId:'Feb',statementId:'issuer-Feb',determinationDate:'2024-02-13',
      evidenceHash:'2ac06af14127198d9c4cb66bcc76f8785e2128468e736527ddf767a08a30f951',trustStatement:statement}),
    event('claim','STRUCTURED_EFFECT',effect,{instrumentId:'A2A',periodId:'Feb',registerId:'reg',noticeId:'notice',confirmedInterest:'7.22',confirmedPrincipal:'0'}),
    event('receipt','STRUCTURED_RECEIPT',effect,{instrumentId:'A2A',periodId:'Feb',effectId:'claim',confirmedCash:'7.22'}),
    event('exit','STRUCTURED_SELL',effect,{instrumentId:'A2A',quantity:'2445',price:'100',settlementAccrued:'0',confirmedCash:'2445'}),
    event('july','COUPON','2024-07-09',{instrumentId:'ARG',amount:'5'}),
    event('january','COUPON',installment,{instrumentId:'ARG',amount:'5'}),
    event('principal','BOND_PRINCIPAL_PAYMENT',installment,{instrumentId:'ARG',sourceRef:'illustrative-confirmed-payment',registeredQuantity:'1',openingPrincipalPerUnit:'1000',closingPrincipalPerUnit:'900',amount:'100'})];
  const assets=[sovereign,note],prices={ARG:'100',A2A:'100','A2A-accrued':'0'};
  const owing=observe(assets,events.slice(0,6),effect,prices).accounting[0];
  assert.deepEqual([owing.cash,owing.marketValue,owing.receivable,owing.accruedIncome,owing.nav],['6555','3445','7.22','1','10008.22']);
  const final=observe(assets,events,installment,{ARG:'100'}),r=final.accounting[0];
  assert.deepEqual([r.cash,r.costBasis,r.marketValue,r.income,r.realizedPnl,r.nav],['9117.22','900','900','17.22','0','10017.22']);
  assert.equal(final.nominalDebt![0].outstandingPrincipal,'900');
  const store=new EventStore(':memory:');try{
    store.appendInstruments(assets);const service=new AccountingService(store);service.appendEvents(events);
    const m={id:'old-arg',kind:'PRICE',currency:'USD',convention:'PER_100_FACE',key:'ARG',source:'custodian',value:'99',observedAt:effect+'T12:00:00Z',recordedAt:effect+'T14:00:00Z'};
    store.appendMarketObservations([m,{...m,id:'corrected-arg',value:'100',supersedes:'old-arg',recordedAt:'2024-03-01T09:00:00Z'}]);
    for(const [knownAt,nav] of [['2024-02-20T23:00:00Z','9998.22'],['2024-03-02T23:00:00Z','10008.22']]){
      const selected=store.resolveMarketData({asOf:effect,source:'custodian',maxAgeDays:0,keys:['ARG'],knownAt});
      const v=JSON.parse(service.reportJson('bundle',{asOf:effect,knownAt,prices:selected.prices,includeJournals:true})).accounting[0];
      assert.deepEqual([v.cash,v.nav],['9007.22',nav]);
    }
    const history=JSON.parse(service.ledgerHistoryJson({flowTiming:'end-of-day',checkpoints:[{date:start,prices:{ARG:'100'}},
      {date:effect,prices:{ARG:'100'}},{date:installment,prices:{ARG:'100'}}]}));
    assert.equal(history.timeWeightedReturn,'0.001722');
  }finally{store.close();}
});
