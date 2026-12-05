import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountingEngine } from '../src/core/engine.js';
import { D } from '../src/core/money.js';
import type { AccountingEvent, Instrument, DisposalMethod } from '../src/core/types.js';
import { reportBundle } from '../src/reports/bundle.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import { EventStore } from '../src/api/store.js';
import { AccountingService } from '../src/api/service.js';
import { eventSchema, instrumentSchema } from '../src/api/schemas.js';
import { makeServer } from '../src/api/server.js';
import { validateQuoteInstrument } from '../src/core/market-data.js';
import { loanModule, type LoanTerms } from '../src/instruments/loan.js';

const start='2025-01-01',end='2025-01-31';
function facility(overrides:Partial<LoanTerms>={}):Instrument {
  return {id:'L',name:'Credit facility',assetClass:'loan',currency:'USD',issueDate:start,maturityDate:'2025-10-01',
    loanTerms:{facilityKind:'REVOLVER',committedAmount:'10000',dayCount:'ACT/360',rateKind:'FIXED',fixedRate:'0.06',commitmentFeeRate:'0.0036',
      upfrontFeePolicy:'EXPLICIT_EARNED_AND_BASIS_DISCOUNT',undrawnValuation:'ZERO_UNDRAWN',recognition:'EXPLICIT_PERIOD_ACCRUAL',pikAvailability:'USES_REVOLVER_LIMIT',...overrides}};
}
function event(type:AccountingEvent['type'],id:string,date:string,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {type,id,effectiveDate:date,recordedAt:date+'T12:00:00Z',portfolioId:'P',...(type==='DEPOSIT'?{}:{instrumentId:'L'}),...fields};
}
const deposit=event('DEPOSIT','fund',start,{amount:'20000'}),open=event('LOAN_OPEN','open',start);
function draw(id:string,date:string,quantity:string,earnedFee:string,discountFee:string,confirmedCash:string) {
  return event('LOAN_DRAW',id,date,{quantity,earnedFee,discountFee,confirmedCash});
}
function accrue(id:string,date:string,confirmedInterest:string,confirmedCommitmentFee:string) {
  return event('LOAN_ACCRUE',id,date,{confirmedInterest,confirmedCommitmentFee});
}
const d=draw('D',start,'6000','20','40','5940'),a=accrue('A',end,'30','1.2');
const k=event('LOAN_CAPITALIZE','K',end,{amount:'10'}),c=event('LOAN_COLLECT','C',end,{cashInterest:'20',commitmentFee:'1.2',confirmedCash:'21.2'});
const bookA=[deposit,open,d,a,k,c];
const view=(e:AccountingEngine,date:string,price='100')=>reportBundle(e.states.values(),e.instruments,e.modules,{L:price},date);
function balances(e:AccountingEngine,date:string,price='100'){
  const report=view(e,date,price),r=report.accounting[0];
  assert.ok(report.lotReconciliation[0].reconciled);
  return [r.cash,r.marketValue,r.costBasis,r.receivable,r.accruedIncome,r.unrealizedPnl,r.income,r.nav];
}

test('6A frozen revolver book A from opening to accrual to noncash PIK and cash; daily NAV and TWR',()=>{
  const i=facility(),e=new AccountingEngine([i]);
  for(const row of [deposit,open,d])e.apply(row);
  assert.deepEqual(balances(e,start),['14060','6000','5960','0','0','40','20','20060']);
  assert.deepEqual(balances(e,'2025-01-16'),['14060','6000','5960','0','15.6','40','20','20075.6']);
  e.apply(a);assert.deepEqual(balances(e,end),['14060','6000','5960','31.2','0','40','51.2','20091.2']);
  e.apply(k);e.apply(c);
  assert.deepEqual(balances(e,end),['14081.2','6010','5970','0','0','40','51.2','20091.2']);
  assert.deepEqual(balances(e,end,'98'),['14081.2','5889.8','5970','0','0','-80.2','51.2','19971']);
  const r=view(e,end,'98'),f=r.accounting[0].loanFacilities![0];
  assert.deepEqual([f.availableCommitment,f.cashDrawsToDate,f.fundedPrincipal],['3990','6000','6010']);
  assert.deepEqual(f.claimUses.map(u=>[u.eventId,u.lotId,u.amount]),[['K','D','10'],['C','D','20']]);
  assert.deepEqual(r.openTaxLots.map(l=>[l.lotId,l.remainingCleanCostBasis,l.cleanMarketValue]),[['D','5960','5880'],['K','10','9.8']]);
  const state=e.states.get('P')!;
  assert.deepEqual(state.journals.filter(j=>j.eventId==='K').map(j=>[j.account,j.debit,j.credit]),[['investments','10','0'],['loan_receivable','0','10']]);
  for(const row of bookA)assert.equal(state.journals.filter(j=>j.eventId===row.id).reduce((n,j)=>n.add(j.debit).sub(j.credit),new D(0)).toFixed(),'0');
  const h=ledgerHistory([i],bookA,{flowTiming:'end-of-day',checkpoints:[{date:start,prices:{L:'100'}},{date:end,prices:{L:'98'}}]});
  assert.equal(h.timeWeightedReturn,new D(-89).div(20060).toDP(48).toFixed());
});
const methods=[
  ['FIFO','110','10','120',['A','B']],['LIFO','110','10','120',['C','B']],['HIFO','118','2','112',['B','A']],
  ['LOFO','103','17','127',['C','A']],['SPECIFIC','114','6','116',['A','B','C']],['POOLED_AVERAGE','110.4','9.6','119.6',['A','B']]
] as const;
for(const [method,removed,gain,basis,ids] of methods)test('6A frozen book B par repayment '+method,()=>{
  const i=facility({fixedRate:'0',commitmentFeeRate:'0'}),pooled=method==='POOLED_AVERAGE';
  const e=new AccountingEngine([i],pooled?{pooledAverageCostBooks:{P:['L']}}:{});
  const selections=method==='SPECIFIC'?[{lotId:'A',quantity:'20'},{lotId:'B',quantity:'80'},{lotId:'C',quantity:'20'}]:undefined;
  e.replay([{...deposit,amount:'1000'},open,draw('A',start,'100','0','10','90'),accrue('stub1','2025-01-02','0','0'),
    draw('B','2025-01-02','100','0','0','100'),accrue('stub2','2025-01-03','0','0'),draw('C','2025-01-03','50','0','10','40'),
    event('LOAN_REPAY','R','2025-01-03',{quantity:'120',confirmedCash:'120',...(pooled?{}:{disposalMethod:method as DisposalMethod}),...(selections?{lotSelections:selections}:{})})]);
  const r=view(e,'2025-01-03');assert.ok(r.lotReconciliation[0].reconciled);
  assert.deepEqual([r.accounting[0].cash,r.accounting[0].nav,r.accounting[0].realizedPnl,r.accounting[0].costBasis],['890','1020',gain,basis]);
  assert.deepEqual(r.disposalTaxLots.map(l=>l.lotId),ids);assert.equal(r.disposalTaxLots.reduce((s,l)=>s.add(l.cost),new D(0)).toFixed(),removed);
});
test('Secured lender source rates, floating reset, zero funded fees, full repayment with detached interest provenance',()=>{
  const i=facility({rateKind:'EXPLICIT_RESET',spread:'0.0115',fixedRate:undefined,committedAmount:'30000000',commitmentFeeRate:'0.0035'});
  const e=new AccountingEngine([i]);e.replay([{...deposit,amount:'40000000'},open]);
  const nil=view(e,end).accounting[0];assert.equal(nil.accruedIncome,'8750');assert.equal(nil.nonLotAccruedIncome,'8750');
  e.apply(event('LOAN_RESET','reset',start,{benchmarkRate:'0.0485'}));e.apply(draw('funded',start,'12000000','0','0','12000000'));
  e.apply(accrue('month',end,'60000','5250'));
  e.apply(event('LOAN_REPAY','retire',end,{quantity:'12000000',confirmedCash:'12000000'}));
  const r=view(e,end);assert.equal(r.openTaxLots.length,0);assert.equal(r.accounting[0].receivable,'65250');
  assert.equal(r.accounting[0].loanFacilities![0].availableCommitment,'30000000');assert.ok(r.lotReconciliation[0].reconciled);
  e.apply(event('LOAN_COLLECT','collect',end,{cashInterest:'60000',commitmentFee:'5250',confirmedCash:'65250'}));
  e.apply(event('LOAN_CLOSE','close',end));
  const f=view(e,'2026-01-01').accounting[0].loanFacilities![0];
  assert.equal(f.availableCommitment,'0');assert.equal(f.claimUses[0].lotId,'funded');
});
test('Delayed-draw cash capacity cannot recycle; PIK increases interest-bearing principal beyond committed cash',()=>{
  for(const kind of ['DELAYED_DRAW_TERM','REVOLVER'] as const){
    const e=new AccountingEngine([facility({facilityKind:kind,committedAmount:'6000'})]);e.replay([deposit,open,d,accrue('a',end,'30','0')]);
    if(kind==='REVOLVER')assert.throws(()=>e.apply(k),/capacity/);else e.apply(k);
    e.apply(event('LOAN_REPAY','R',end,{quantity:'50',confirmedCash:'50'}));
    const f=view(e,end).accounting[0].loanFacilities![0];
    assert.equal(f.availableCommitment,kind==='REVOLVER'?'50':'0');
    const advance=draw('next',end,'50','0','0','50');
    if(kind==='REVOLVER')e.apply(advance);else assert.throws(()=>e.apply(advance),/advance/);
  }
});
test('6A cent ties preserve cumulative accrual across supplied recognition intervals, with changing lot weights',()=>{
  const e=new AccountingEngine([facility({committedAmount:'100',fixedRate:'0.036',commitmentFeeRate:'0'})]);
  e.replay([deposit,open,draw('X',start,'25','0','0','25'),draw('Y',start,'25','0','0','25')]);
  const next='2025-01-02',after='2025-01-03';
  assert.equal(view(e,next).accounting[0].accruedIncome,'0');
  e.apply(accrue('tie',next,'0','0'));
  const rows=view(e,after).openTaxLots;assert.deepEqual(rows.map(l=>l.accruedMarketValue),['0','0.01']);
  e.apply(accrue('cent',after,'0.01','0'));
  const f=view(e,after).accounting[0].loanFacilities![0];assert.equal(f.claims[0].lotId,'Y');
});
test('6A invalid direct/wire inputs, dates, caps and nonmutating event/batch boundaries',()=>{
  const i=facility(),e=new AccountingEngine([i]);e.replay(bookA);
  const before=structuredClone(e.states);
  for(const invalid of [
    event('LOAN_DRAW','early','2025-02-01',{quantity:'1',earnedFee:'0',discountFee:'0',confirmedCash:'1'}),
    event('LOAN_REPAY','tooMuch',end,{quantity:'6011',confirmedCash:'6011'}),{...c,id:'again'}, {...k,id:'again'},
    {...a,id:'dup'},{...open,id:'second',effectiveDate:end},event('LOAN_CLOSE','close',end),
    event('LOAN_RESET','reset',end,{benchmarkRate:'0'}),{...d,id:'bad-draw',effectiveDate:end,quantity:'0.001'},
    event('BUY','other',end,{quantity:'1',price:'1',settlementDate:end}),event('DEPOSIT','wrong',end,{amount:'10',earnedFee:'1'}),
  ]){assert.throws(()=>e.apply(invalid));assert.deepEqual(e.states,before);}
  assert.throws(()=>e.prepareBatch([event('LOAN_REPAY','valid',end,{quantity:'10',confirmedCash:'10'}),event('LOAN_REPAY','bad',end,{quantity:'999999',confirmedCash:'999999'})]));
  assert.deepEqual(e.states,before);
  assert.throws(()=>eventSchema.parse({...a,amount:'1'}));assert.throws(()=>instrumentSchema.parse({...i,extra:true}));
  assert.throws(()=>new AccountingEngine([facility({rateKind:'EXPLICIT_RESET',spread:'0'})]));
  assert.throws(()=>loanModule.tradePrincipal(i,'1','100'));assert.throws(()=>loanModule.accruedInterest(i,'1',start));
  assert.throws(()=>view(e,'2026-01-01'),/Matured/);
  const quote={id:'quote',key:'L',kind:'PRICE' as const,currency:'USD',convention:'PER_100_FACE' as const,value:'98',observedAt:end+'T12:00:00Z',recordedAt:end+'T12:00:00Z',source:'agent'};
  validateQuoteInstrument(quote,i);assert.throws(()=>validateQuoteInstrument({...quote,convention:'PER_UNIT'},i));
});
test('6A SQLite correction, mixed equity, atomic failed append, and durable reopen reproduce the exact report',()=>{
  const dir=mkdtempSync(join(tmpdir(),'loan-book-')),path=join(dir,'book.sqlite');let store=new EventStore(path);
  try{
    const equity:Instrument={id:'E',assetClass:'equity',name:'ordinary',currency:'USD'};
    store.appendInstruments([facility(),equity]);let service=new AccountingService(store);
    const buy=event('BUY','eq',start,{instrumentId:'E',quantity:'3',price:'100',settlementDate:start});
    const settle={...event('SETTLE','eqcash',start,{tradeId:'eq'}),instrumentId:undefined};
    service.appendEvents([...bookA.slice(0,3),buy,settle,...bookA.slice(3)]);
    const report=(knownAt?:string)=>JSON.parse(service.reportJson('bundle',{asOf:end,prices:{L:'100',E:'110'},includeJournals:true,knownAt}));
    const old=report();assert.equal(old.accounting[0].nav,'20121.2');
    service.appendEvents([{...d,id:'D2',supersedes:'D',recordedAt:'2025-02-02T12:00:00Z',earnedFee:'10',confirmedCash:'5950'}]);
    assert.equal(report(end+'T23:59:59Z').accounting[0].nav,'20121.2');
    const corrected=report();assert.equal(corrected.accounting[0].cash,'13771.2');assert.equal(corrected.accounting[0].income,'41.2');assert.equal(corrected.accounting[0].nav,'20111.2');
    assert.equal(corrected.accounting[0].loanFacilities[0].claimUses[0].lotId,'D2');
    const count=store.events().length,revision=store.revisionToken();
    assert.throws(()=>service.appendEvents([event('LOAN_REPAY','good',end,{quantity:'1',confirmedCash:'1'}),event('LOAN_REPAY','bad',end,{quantity:'6011',confirmedCash:'6011'})]));
    assert.equal(store.events().length,count);assert.equal(store.revisionToken(),revision);assert.deepEqual(report(),corrected);
    store.close();store=new EventStore(path);service=new AccountingService(store);assert.deepEqual(report(),corrected);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
test('6A pooled basis transfers reconcile every journal lot after a fractional-cent basis reallocation',()=>{
  const e=new AccountingEngine([facility({fixedRate:'0',commitmentFeeRate:'0'})],{pooledAverageCostBooks:{P:['L']}});
  e.replay([deposit,open,draw('one',start,'0.03','0','0','0.03'),draw('two',start,'0.08','0','0.06','0.02'),
    event('LOAN_REPAY','r1',start,{quantity:'0.04',confirmedCash:'0.04'}),draw('three',start,'0.10','0','0.01','0.09'),
    event('LOAN_REPAY','r2',start,{quantity:'0.11',confirmedCash:'0.11'})]);
  const s=e.states.get('P')!,p=s.positions.get('L')!;
  for(const id of ['one','two','three']){
    const ledger=s.journals.filter(j=>j.account==='investments'&&j.lotId===id).reduce((n,j)=>n.add(j.debit).sub(j.credit),new D(0));
    assert.equal(ledger.toFixed(),p.lots.find(l=>l.id===id)?.cost??'0');
  }
  assert.ok(s.basisAdjustments!.length>0);
});
test('6A actual HTTP validates and persists facility, market data quotes, six-method policy and rollback',async()=>{
  const store=new EventStore(':memory:'),server=makeServer(store);
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const base='http://127.0.0.1:'+String((server.address() as {port:number}).port);
  const post=async (path:string,body:unknown)=>{
    const response=await fetch(base+path,{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'}});
    return {status:response.status,data:await response.json() as any};
  };
  try {
    assert.equal((await post('/instruments',[facility()])).status,201);
    assert.equal((await post('/books',[{portfolioId:'P',instrumentId:'L',method:'POOLED_AVERAGE'}])).status,201);
    assert.equal((await post('/events',bookA)).status,201);
    assert.equal((await post('/events',[event('LOAN_REPAY','r',end,{quantity:'1',confirmedCash:'1'}),{...k,id:'bad'}])).status,400);
    assert.equal(store.events().length,bookA.length);
    assert.equal((await post('/events',[{...d,id:'D2',supersedes:'D',earnedFee:'10',confirmedCash:'5950',recordedAt:'2025-02-02T12:00:00Z'}])).status,201);
    const quote={id:'q',key:'L',kind:'PRICE',currency:'USD',convention:'PER_100_FACE',value:'98',observedAt:end+'T10:00:00Z',recordedAt:end+'T11:00:00Z',source:'broker'};
    assert.equal((await post('/market-data',[quote])).status,201);
    const marketData={source:'broker',keys:['L'],maxAgeDays:1};
    const old=await post('/reports/accounting',{asOf:end,knownAt:end+'T23:59:59Z',marketData,includeJournals:true});
    assert.equal(old.status,200);assert.equal(old.data.report.total.nav,'19971');
    const latest=await post('/reports/accounting',{asOf:end,marketData});assert.equal(latest.data.report.total.nav,'19961');
    const hist=await post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:[{date:start,prices:{L:'100'}},{date:end,prices:{L:'98'}}]});
    assert.equal(hist.status,200);assert.equal(hist.data.snapshots.at(-1).nav,'19961');
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();}
});
test('6A instrument elections, ACT/365F, floating reset restrictions, cash confirmation and time boundaries',()=>{
  const reference=facility(),e=new AccountingEngine([reference]);
  for(const i of [
    {...reference,id:''},{...reference,currency:'GBP'},{...reference,loanTerms:undefined},
    {...reference,extra:1},{...reference,loanTerms:{...reference.loanTerms!,extra:'bad'}},
    {...reference,maturityDate:start},facility({upfrontFeePolicy:'other' as never}),facility({facilityKind:'other' as never}),
    facility({dayCount:'other' as never}),facility({undrawnValuation:'other' as never}),facility({recognition:'other' as never}),
    facility({pikAvailability:'other' as never}),facility({committedAmount:'2.001'}),facility({commitmentFeeRate:'-1'}),
    facility({rateKind:'other' as never}),facility({fixedRate:undefined}),facility({fixedRate:'-0.03'})
  ])assert.throws(()=>new AccountingEngine([i]));
  assert.throws(()=>loanModule.marketValue(reference,'-1','100',start));
  assert.throws(()=>e.apply(d));assert.throws(()=>e.apply({...open,effectiveDate:'2024-12-31'}));e.apply(open);
  assert.throws(()=>e.apply({...d,confirmedCash:'5939'}),/funding cash/);assert.throws(()=>e.apply(d),/Insufficient cash/);
  assert.throws(()=>e.apply({...a,amount:'1'}),/Unsupported/);
  const floating=facility({dayCount:'ACT/365F',rateKind:'EXPLICIT_RESET',fixedRate:undefined,spread:'0.015',commitmentFeeRate:'0'}),r=new AccountingEngine([floating]);
  r.replay([deposit,open]);assert.throws(()=>r.apply(d));assert.throws(()=>r.apply(event('LOAN_RESET','x',start,{benchmarkRate:'-0.02'})));
  const reset=event('LOAN_RESET','r0',start,{benchmarkRate:'-0.005'});r.apply(reset);assert.throws(()=>r.apply({...reset,id:'twice'}));
  r.apply(d);r.apply(accrue('act365',end,'4.93','0'));
  assert.throws(()=>view(r,start),/precedes/);assert.throws(()=>r.apply({...d,id:'tooLate',effectiveDate:'2026-01-01'}),/outside/);
  const empty=new AccountingEngine([facility({fixedRate:'0',commitmentFeeRate:'0'})]);empty.apply(open);
  assert.equal(view(empty,'2026-01-01').accounting[0].loanFacilities![0].availableCommitment,'0');
  assert.throws(()=>view(e,'2026-01-01'),/Matured/); // A wholly undrawn facility still has a positive fee claim.
});
test('6A independent settlement slices and corruption checks preserve source claims',()=>{
  const i=facility({commitmentFeeRate:'0'}),e=new AccountingEngine([i]);
  e.replay([deposit,open,draw('a',start,'3000','0','0','3000'),draw('b',start,'3000','0','0','3000'),accrue('month',end,'30','0')]);
  e.apply(event('LOAN_COLLECT','some',end,{cashInterest:'5',commitmentFee:'0',confirmedCash:'5'}));
  e.apply(event('LOAN_CAPITALIZE','pik',end,{amount:'20'}));
  const state=e.states.get('P')!,p=state.positions.get('L')!,f=p.loanFacility!;
  assert.deepEqual(f.claimUses.map(u=>[u.lotId,u.amount]),[['a','5'],['a','10'],['b','10']]);
  f.claims.at(-1)!.remaining='0';
  assert.throws(()=>e.apply(event('LOAN_COLLECT','bad',end,{cashInterest:'5',commitmentFee:'0',confirmedCash:'5'})),/mismatch/);
  f.rate=undefined;assert.throws(()=>view(e,'2025-02-01'),/Missing dated/);
  f.rate='0.06';delete p.lots[0].income;
  e.apply(accrue('later','2025-02-01','1','0'));assert.equal(state.positions.get('L')!.lots[0].income,'0.5');
});
