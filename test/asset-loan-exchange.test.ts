import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AccountingEngine,selectEvents} from '../src/core/engine.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {exchangeLotId} from '../src/core/loan-exchange.js';
import {D} from '../src/core/money.js';
import {EventStore} from '../src/api/store.js';
import {AccountingService} from '../src/api/service.js';
import {makeServer} from '../src/api/server.js';
import {reportBundle} from '../src/reports/bundle.js';
import {ledgerHistory} from '../src/reports/ledger-history.js';
const start='2025-01-01',day='2025-01-31',after='2025-03-02',late='2025-07-01T09:00:00Z';
const source:Instrument={id:'L',assetClass:'loan',currency:'USD',name:'Old facility',issueDate:start,maturityDate:'2025-12-31',
  loanTerms:{facilityKind:'REVOLVER',committedAmount:'6000',dayCount:'ACT/360',rateKind:'FIXED',fixedRate:'0',commitmentFeeRate:'0',
    upfrontFeePolicy:'EXPLICIT_EARNED_AND_BASIS_DISCOUNT',undrawnValuation:'ZERO_UNDRAWN',recognition:'EXPLICIT_PERIOD_ACCRUAL',pikAvailability:'USES_REVOLVER_LIMIT'},
  creditTerms:{profile:'CONFIRMED_USD_LENDER_WORKOUT_V1',impairmentPolicy:'DIRECT_CLEAN_BASIS_WRITE_DOWN',retainedRightsValuation:'ZERO_UNTIL_CONFIRMED_RECOVERY'}};
const shares:Instrument={id:'S',assetClass:'equity',currency:'USD',name:'Successor shares'};
const debt:Instrument={...source,id:'T',issueDate:day,loanTerms:{...source.loanTerms!,facilityKind:'DELAYED_DRAW_TERM',committedAmount:'3600',fixedRate:'0.06'}};
const assets=[source,shares,debt],prices={L:'70',S:'5',T:'90'};
function ev(id:string,type:AccountingEvent['type'],effectiveDate=day,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {type,id,effectiveDate,recordedAt:effectiveDate+'T12:00:00Z',portfolioId:'P',
    ...(['DEPOSIT','SETTLE'].includes(type)?{}:{instrumentId:'L'}),...fields};
}
const draw=(id:string,quantity:string,net:string)=>ev(id,'LOAN_DRAW',start,{quantity,earnedFee:'0',discountFee:new D(quantity).sub(net).toFixed(),confirmedCash:net});
const prefix=[ev('capital','DEPOSIT',start,{amount:'20000'}),ev('open','LOAN_OPEN',start),draw('A','4000','3800'),draw('B','2000','2000'),
  ev('stop','LOAN_NONACCRUAL',start)];
const x=ev('x','LOAN_EXCHANGE',day,{confirmedCash:'360',confirmedTotalFairValue:'4200',residualElection:'KEEP_RIGHTS',
  cashAllocations:[{sourceLotId:'A',cashAmount:'240'},{sourceLotId:'B',cashAmount:'120'}],exchangeLegs:[
    {targetInstrumentId:'S',kind:'NATIVE_USD_EQUITY',quantity:'120',unitFairPrice:'5',fairValue:'600',allocations:[
      {sourceLotId:'A',quantity:'80',fairValue:'400'},{sourceLotId:'B',quantity:'40',fairValue:'200'}]},
    {targetInstrumentId:'T',kind:'NATIVE_REPLACEMENT_TERM_LOAN',quantity:'3600',unitFairPrice:'90',fairValue:'3240',allocations:[
      {sourceLotId:'A',quantity:'2400',fairValue:'2160'},{sourceLotId:'B',quantity:'1200',fairValue:'1080'}]}]});
const id=(src:string,target:string,action='x')=>exchangeLotId(action,'L',src,target);
const lotSale=ev('sale','SELL',day,{instrumentId:'S',quantity:'40',price:'6',settlementDate:day,disposalMethod:'SPECIFIC',lotSelections:[{lotId:id('B','S'),quantity:'40'}]});
const settle=ev('settled','SETTLE',day,{tradeId:'sale'});
const repay=ev('repay','LOAN_REPAY',day,{instrumentId:'T',quantity:'1200',confirmedCash:'1200',disposalMethod:'SPECIFIC',lotSelections:[{lotId:id('B','T'),quantity:'1200'}]});
function view(e:AccountingEngine,date=day,p:Record<string,string>=prices) {
  const b=reportBundle(e.states.values(),e.instruments,e.modules,p,date);assert.ok(b.lotReconciliation[0].reconciled);return b;
}
test('6B2 mixed Y actual native equity and debt on fair consideration, cash zero on issued term loan, accrued 18 and end-to-end journals',()=>{
  const e=new AccountingEngine(assets);e.replay(prefix);
  assert.equal(view(e).accounting[0].nav,'18400');e.apply(x);
  const b=view(e),a=b.accounting[0],f=a.loanFacilities!;
  assert.deepEqual([a.cash,a.nav,a.costBasis,a.marketValue,a.realizedPnl,a.unrealizedPnl],['14560','18400','3840','3840','-1600','0']);
  const old=f.find(r=>r.instrumentId==='L')!,issued=f.find(r=>r.instrumentId==='T')!;
  assert.deepEqual([old.closed,old.fundedPrincipal,old.availableCommitment,issued.fundedPrincipal,issued.cashDrawsToDate,issued.noncashExchangedPrincipal,issued.availableCommitment],[true,'0','0','3600','0','3600','0']);
  assert.deepEqual(old.exchange!.sourceLots.map(r=>[r.sourceLotId,r.totalFairValue,r.realizedPnl]),[['A','2800','-1000'],['B','1400','-600']]);
  assert.deepEqual(b.openTaxLots.map(l=>[l.exchangeEventId,l.sourceInstrumentId,l.sourceLotId,l.targetInstrumentId,l.remainingCleanCostBasis]),
    [['x','L','A','S','400'],['x','L','B','S','200'],['x','L','A','T','2160'],['x','L','B','T','1080']]);
  const journal=e.states.get('P')!.journals.filter(j=>j.eventId==='x');
  assert.equal(journal.reduce((n,j)=>n.add(j.debit).sub(j.credit),new D(0)).toFixed(),'0');
  assert.deepEqual(journal.filter(j=>j.account==='investments'&&j.debit!=='0').map(j=>[j.instrumentId,j.debit]),[['S','400'],['S','200'],['T','2160'],['T','1080']]);
  assert.throws(()=>e.apply({...draw('extra','1','1'),instrumentId:'T',effectiveDate:day}),/advance/);
  const earned=ev('earned','LOAN_ACCRUE',after,{instrumentId:'T',confirmedInterest:'18',confirmedCommitmentFee:'0'});
  e.apply(earned);assert.equal(view(e,after).accounting[0].nav,'18418');
  const h=ledgerHistory(assets,[...prefix,x,earned],{flowTiming:'end-of-day',checkpoints:[{date:start,prices},{date:day,prices},{date:after,prices}]});
  assert.equal(h.timeWeightedReturn,new D(18).div(18400).toDP(48).toFixed());
});
test('6B2 actual SEC Iracore cost, fair equity at surrender and subsequent supplied price',()=>{
  const original={...source,loanTerms:{...source.loanTerms!,committedAmount:'25000000'}},e=new AccountingEngine([original,shares]);
  e.replay([ev('cap','DEPOSIT',start,{amount:'30000000'}),prefix[1],draw('A','25000000','21400000'),prefix[4]]);const mark={L:'28',S:'10'};
  assert.equal(view(e,day,mark).accounting[0].nav,'15600000');
  e.apply({...x,confirmedCash:'0',confirmedTotalFairValue:'7000000',cashAllocations:[],exchangeLegs:[{targetInstrumentId:'S',kind:'NATIVE_USD_EQUITY',quantity:'700000',unitFairPrice:'10',fairValue:'7000000',allocations:[{sourceLotId:'A',quantity:'700000',fairValue:'7000000'}]}]});
  const a=view(e,day,mark).accounting[0];assert.deepEqual([a.cash,a.nav,a.realizedPnl,a.unrealizedPnl],['8600000','15600000','-14400000','0']);
  assert.equal(view(e,after,{S:'11'}).accounting[0].nav,'16300000');
});
const buy=(id:string,quantity:string,price:string)=>ev(id,'BUY',start,{instrumentId:'S',quantity,price,settlementDate:start});
test('6B2 existing pooled successor target preserves original invoices, share ownership and balanced attribution after subsequent pooled sale',()=>{
  const e=new AccountingEngine(assets,{pooledAverageCostBooks:{P:['S','T']}});e.replay([...prefix,buy('older','20','8'),ev('paid','SETTLE',start,{tradeId:'older'}),x]);
  const b=view(e),lots=b.openTaxLots.filter(r=>r.instrumentId==='S');
  assert.equal(b.accounting[0].nav,'18340');assert.deepEqual(lots.map(r=>r.originalCleanCostBasis),['160','400','200']);
  assert.deepEqual(lots.map(r=>r.remainingCleanCostBasis),['108.571428571428571429','434.285714285714285714','217.142857142857142857']);
  assert.equal(b.basisAdjustments.length,3);
  e.apply(ev('sale','SELL',day,{instrumentId:'S',quantity:'35',price:'6',settlementDate:day}));e.apply(settle);
  const after=view(e,day,{...prices,S:'6'}),s=after.disposalTaxLots.filter(r=>r.saleEventId==='sale');
  assert.equal(s.reduce((n,r)=>n.add(r.cost),new D(0)).toFixed(),'190');
  assert.deepEqual([after.accounting[0].cash,after.accounting[0].nav,after.accounting[0].realizedPnl],['14610','18480','-1580']);
  assert.equal(s[1].exchangeLineage!.sourceLotId,'A');
});
test('6B2 source and exchange logical revisions relink later original tuple references across native equity sale and debt repayment',()=>{
  const events=[...prefix,x,lotSale,settle,repay,{...prefix[3],id:'B2',supersedes:'B',recordedAt:late},{...x,id:'x2',supersedes:'x',recordedAt:late}];
  const e=new AccountingEngine(assets);e.replay(events);
  const b=view(e),a=b.accounting[0];assert.deepEqual([a.cash,a.nav,a.realizedPnl],['16000','18560','-1440']);
  assert.deepEqual(b.disposalTaxLots.filter(r=>r.saleEventId==='sale'||r.saleEventId==='repay').map(r=>[r.lotId,r.exchangeLineage!.sourceLotId]),[[id('B2','S','x2'),'B2'],[id('B2','T','x2'),'B2']]);
  e.replay(events,{knownAt:day+'T23:59:59Z'});assert.equal(view(e).disposalTaxLots.at(-1)!.lotId,id('B','T'));
  const wire=selectEvents([x]);x.exchangeLegs![0].allocations[0].quantity='80.0';assert.equal(wire[0].exchangeLegs![0].allocations[0].quantity,'80');x.exchangeLegs![0].allocations[0].quantity='80';
});
test('6B2 keeps funded claims and retained legal rights separate on source extinguishment and rejects double collections',()=>{
  const left=ev('off','LOAN_CHARGE_OFF',start,{quantity:'100',rightElection:'RETAIN_RIGHT'});
  const right={bucket:'PRINCIPAL' as const,sourceEventId:'off',lotId:'A',amount:'100'};
  for(const residualElection of ['KEEP_RIGHTS','RELEASE_RIGHTS'] as const){
    const e=new AccountingEngine(assets);e.replay([...prefix,left,{...x,residualElection}]);
    const f=view(e).accounting[0].loanFacilities![0];
    assert.equal(f.credit!.retainedPrincipal,residualElection==='KEEP_RIGHTS'?'100':'0');
    const receipt=ev('rec','LOAN_RECOVERY',after,{confirmedCash:'100',rightItems:[right]});
    if(residualElection==='KEEP_RIGHTS')e.apply(receipt);
    assert.throws(()=>e.apply({...receipt,id:'again'}));
    assert.equal(view(e,after).accounting[0].cash,residualElection==='KEEP_RIGHTS'?'14660':'14560');
    assert.throws(()=>e.apply(ev('cure','LOAN_CURE',after,{cureScope:'BOTH'})));
    assert.throws(()=>e.apply({...draw('againLoan','1','1'),effectiveDate:after}));
  }
  const e=new AccountingEngine([{...source,loanTerms:{...source.loanTerms!,fixedRate:'0.06'}},shares,debt]);
  e.replay([...prefix.slice(0,4),ev('earn','LOAN_ACCRUE',day,{confirmedInterest:'30',confirmedCommitmentFee:'0'}),{...prefix[4],effectiveDate:day}]);
  assert.throws(()=>e.apply(x),/claims/);
});
test('6B2 collisions cover previously closed externally named acquisitions and subsequent external capitalized lots',()=>{
  const collision=id('A','S'),b=buy(collision,'2','1'),paid=ev('p','SETTLE',start,{tradeId:collision});
  const sold=ev('sell','SELL',start,{instrumentId:'S',quantity:'2',price:'1',settlementDate:start});
  const e=new AccountingEngine(assets);e.replay([...prefix,b,paid,sold,ev('s','SETTLE',start,{tradeId:'sell'})]);assert.throws(()=>e.apply(x),/collision/);
  const test=new AccountingEngine(assets);test.replay([...prefix,x,ev('earn','LOAN_ACCRUE',after,{instrumentId:'T',confirmedInterest:'18',confirmedCommitmentFee:'0'})]);
  assert.throws(()=>test.apply(ev(id('A','T'),'LOAN_CAPITALIZE',after,{instrumentId:'T',amount:'1'})),/collision/);
  test.apply(ev('pik','LOAN_CAPITALIZE',after,{instrumentId:'T',amount:'1'}));
  assert.equal(view(test,after).accounting[0].loanFacilities!.find(f=>f.instrumentId==='T')!.fundedPrincipal,'3601');
  assert.throws(()=>test.apply({...buy(collision,'1','1'),effectiveDate:after,settlementDate:after}),/collision/);
});
test('6B2 invalid second leg, legal terms, values, source/target collisions, and incomplete cash allocations leave native holdings byte-for-byte intact',()=>{
  const e=new AccountingEngine(assets);e.replay(prefix);
  const stable=structuredClone(e.states.get('P')),leg=x.exchangeLegs![0],debtLeg=x.exchangeLegs![1];
  const bad:Partial<AccountingEvent>[]=[
    {residualElection:undefined},{exchangeLegs:undefined},{cashAllocations:undefined},{confirmedCash:'359'},{confirmedTotalFairValue:'4199'},
    {cashAllocations:[{sourceLotId:'closed',cashAmount:'360'}]},{cashAllocations:[{sourceLotId:'B',cashAmount:'120'},{sourceLotId:'B',cashAmount:'240'}]},
    {exchangeLegs:[leg,{...debtLeg,targetInstrumentId:'L'}]},{exchangeLegs:[leg,{...debtLeg,targetInstrumentId:'unknown'}]},{exchangeLegs:[leg,leg]},
    {exchangeLegs:[{...leg,unitFairPrice:'5.01'}]},{exchangeLegs:[{...leg,allocations:[]}]},{exchangeLegs:[{...leg,quantity:'119.99'}]},
    {exchangeLegs:[{...leg,allocations:[{sourceLotId:'A',quantity:'80',fairValue:'399.99'},{sourceLotId:'B',quantity:'40',fairValue:'200.01'}]}]},
    {exchangeLegs:[{...leg,allocations:[{sourceLotId:'A',quantity:'80',fairValue:'400'}]}]},
    {exchangeLegs:[leg,{...debtLeg,quantity:'3601',fairValue:'3240.9'}]},{exchangeLegs:[leg,{...debtLeg,kind:'NATIVE_USD_EQUITY',quantity:'36',fairValue:'3240'}]},
    {cashAllocations:[],confirmedCash:'0',confirmedTotalFairValue:'600',exchangeLegs:[{...leg,allocations:[{sourceLotId:'A',quantity:'120',fairValue:'600'}]}]},
    {confirmedCash:'-1'},{instrumentId:'S'},{instrumentId:'missing'},{amount:'5'},
    {exchangeLegs:[{...leg,allocations:[{...leg.allocations[0],extraneous:4} as any]}]},
    {exchangeLegs:[{...leg,kind:'FAKE' as any}]},{cashAllocations:[{...x.cashAllocations![0],other:4} as any]}];
  for(const b of bad){assert.throws(()=>e.apply({...x,...b}),JSON.stringify(b));assert.deepEqual(e.states.get('P'),stable);}
  const onDefault=new AccountingEngine(assets);onDefault.replay([...prefix.slice(0,4),ev('notice','LOAN_DEFAULT_NOTICE',start,{undrawnElection:'KEEP_LEGAL_UNDRAWN_SUSPEND_FUNDING'})]);
  assert.throws(()=>onDefault.apply(x),/earnings/);
  const noWorkout=new AccountingEngine(assets);noWorkout.replay(prefix.slice(0,4));assert.throws(()=>noWorkout.apply(x),/workout/);
  assert.throws(()=>e.apply({...prefix[0],id:'extra',exchangeLegs:[]}));
  assert.throws(()=>e.prepareBatch([x,{...lotSale,quantity:'5000'}]));assert.deepEqual(e.states.get('P'),stable);
  e.prepareBatch([x,lotSale,settle,repay]).commit();assert.equal(view(e).accounting[0].nav,'18560');
});
test('6B2 source cohorts can settle cash-only or receive fractional shares at round-to-even cumulative cent boundaries',()=>{
  const e=new AccountingEngine(assets);e.replay([...prefix,{...x,confirmedCash:'0.02',confirmedTotalFairValue:'0.02',cashAllocations:[{sourceLotId:'A',cashAmount:'0.01'},{sourceLotId:'B',cashAmount:'0.01'}],exchangeLegs:[]}]);
  assert.deepEqual([view(e).accounting[0].cash,view(e).accounting[0].nav],['14200.02','14200.02']);
  const s=new AccountingEngine(assets);s.replay([...prefix,{...x,confirmedCash:'1',confirmedTotalFairValue:'1.01',cashAllocations:[{sourceLotId:'A',cashAmount:'1'}],
    exchangeLegs:[{targetInstrumentId:'S',kind:'NATIVE_USD_EQUITY',quantity:'0.002',unitFairPrice:'5',fairValue:'0.01',allocations:[
      {sourceLotId:'A',quantity:'0.001',fairValue:'0'},{sourceLotId:'B',quantity:'0.001',fairValue:'0.01'}]}]}]);
  assert.deepEqual(view(s).openTaxLots.map(r=>r.remainingCleanCostBasis),['0','0.01']);
  const minimal=new AccountingEngine(assets,{retainDisposals:false,retainJournals:false});minimal.replay([...prefix,x]);assert.equal(view(minimal).accounting[0].nav,'18400');
});
test('6B2 exact closed-source successor evidence persists through HTTP, native dependent sale and repayment, cached knownAt, rolls back failed correction and reopens',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'loan-exchange-')),path=join(dir,'test.sqlite');
  async function run(first:boolean){
    const store=new EventStore(path),server=makeServer(store);
    await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
    const url='http://127.0.0.1:'+String((server.address() as {port:number}).port);
    async function post(path:string,data:unknown){const q=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});return {status:q.status,body:await q.json() as any};}
    const query={asOf:day,prices,includeJournals:true};
    try{
      if(first){
        assert.equal((await post('/instruments',assets)).status,201);
        assert.equal((await post('/events',prefix)).status,201);
        const stamp=store.revisionToken();
        assert.equal((await post('/events',[x,{...repay,confirmedCash:'13'}])).status,400);assert.equal(store.revisionToken(),stamp);
        assert.equal((await post('/events',[x,lotSale,settle,repay])).status,201);
        assert.throws(()=>store.appendBookPolicies([{portfolioId:'P',instrumentId:'S',method:'POOLED_AVERAGE'}]),/before any/);
        assert.throws(()=>store.appendBookPolicies([{portfolioId:'P',instrumentId:'T',method:'POOLED_AVERAGE'}]),/before any/);
        assert.equal((await post('/events',[{...x,id:'x2',supersedes:'x',recordedAt:late}])).status,201);
        const before=store.revisionToken(),bad={...x,id:'x3',supersedes:'x2',recordedAt:'2025-07-02T09:00:00Z',exchangeLegs:[]};
        assert.equal((await post('/events',[bad])).status,400);assert.equal(store.revisionToken(),before);
      }
      const old=await post('/reports/accounting',{...query,knownAt:day+'T23:59:59Z'}),now=await post('/reports/accounting',query);
      const history=await post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:[{date:start,prices},{date:day,prices}]});
      assert.equal(history.status,200);assert.equal(old.status,200);assert.equal(now.status,200);assert.equal(now.body.total.nav,'18560');
      assert.equal(old.body.portfolios[0].loanFacilities[0].exchange.eventId,'x');assert.equal(now.body.portfolios[0].loanFacilities[0].exchange.eventId,'x2');
      const again=await post('/reports/accounting',query);assert.deepEqual(again,now);
      return {old,now,history};
    }finally{await new Promise<void>(ok=>server.close(()=>ok()));store.close();}
  }
  try{const original=await run(true);assert.deepEqual(await run(false),original);}finally{rmSync(dir,{recursive:true,force:true});}
});
test('6B2 second restructuring traces original funded loan through nested successor debt, first action revision and native final equity election',()=>{
  const second=ev('y','LOAN_EXCHANGE',day,{instrumentId:'T',confirmedCash:'0',confirmedTotalFairValue:'180',residualElection:'RELEASE_RIGHTS',cashAllocations:[],
    exchangeLegs:[{targetInstrumentId:'S',kind:'NATIVE_USD_EQUITY',quantity:'36',unitFairPrice:'5',fairValue:'180',allocations:[
      {sourceLotId:id('A','T'),quantity:'24',fairValue:'120'},{sourceLotId:id('B','T'),quantity:'12',fairValue:'60'}]}]});
  const nested=exchangeLotId('y','T',id('B','T'),'S');
  const events=[...prefix,x,ev('stopT','LOAN_NONACCRUAL',day,{instrumentId:'T'}),second,
    {...lotSale,quantity:'12',lotSelections:[{lotId:nested,quantity:'12'}]},settle,{...x,id:'x2',supersedes:'x',recordedAt:late}];
  const e=new AccountingEngine(assets);e.replay(events);
  const b=view(e),s=b.disposalTaxLots.find(r=>r.saleEventId==='sale')!;
  assert.equal(s.lotId,exchangeLotId('y','T',id('B','T','x2'),'S'));
  assert.equal(b.disposalTaxLots.filter(r=>r.saleEventId==='y')[1].exchangeLineage!.sourceLotId,'B');
  assert.equal(b.accounting[0].cash,'14632');
});
test('6B2 confirmed post-maturity legal extinguishment, missing notice fields and memory-only mapping validation',()=>{
  const shortened={...source,maturityDate:'2025-01-15'},e=new AccountingEngine([shortened,shares,debt]);e.replay([...prefix,x]);
  assert.equal(view(e).accounting[0].loanFacilities![0].exchange!.confirmedTotalFairValue,'4200');
  const malformed={...x,cashAllocations:undefined,exchangeLegs:undefined};
  assert.throws(()=>new AccountingEngine(assets).replay([...prefix,malformed]),/Incomplete/);
});
test('6B2 exchange lot identity remains local when another portfolio trades a tuple-shaped external ID; nested corporate action retains original legal source',()=>{
  const key=id('B','S'),foreign=buy(key,'1','1'),merger=ev('merger','EQUITY_MERGER',day,{instrumentId:'S',targetInstrumentId:'V',ratio:'1'});
  const e=new AccountingEngine([...assets,{...shares,id:'V'}]);
  const old=[{...prefix[0],id:'foreignCapital',portfolioId:'Q'},{...foreign,portfolioId:'Q'},...prefix,x,merger,
    ev('tender','EQUITY_CASH_TENDER',day,{instrumentId:'V',cashPerShare:'6'}),
    {...foreign,id:'externalRevision',portfolioId:'Q',supersedes:key,recordedAt:late},{...x,id:'x2',supersedes:'x',recordedAt:late}];
  e.replay(old);
  const rows=e.states.get('P')!.disposals!.filter(r=>r.saleEventId==='tender');
  assert.deepEqual(rows.map(r=>[r.exchangeLineage!.exchangeEventId,r.exchangeLineage!.sourceLotId,r.exchangeLineage!.targetInstrumentId]),[['x2','A','S'],['x2','B','S']]);
  assert.equal(e.states.get('Q')!.positions.get('S')!.lots[0].id,'externalRevision');
});
test('6B2 accrued replacement collections use native facility semantics; released/corrected daughter writeoff identities survive the original exchange correction',()=>{
  const charge=ev('lost','LOAN_CHARGE_OFF',day,{instrumentId:'T',quantity:'1200',rightElection:'RETAIN_RIGHT',disposalMethod:'SPECIFIC',lotSelections:[{lotId:id('B','T'),quantity:'1200'}]});
  const recovery=ev('restore','LOAN_RECOVERY',day,{instrumentId:'T',confirmedCash:'40',rightItems:[{sourceEventId:'lost',bucket:'PRINCIPAL',lotId:id('B','T'),amount:'40'}]});
  const e=new AccountingEngine(assets);e.replay([...prefix,x,ev('defaultT','LOAN_DEFAULT_NOTICE',day,{instrumentId:'T',undrawnElection:'KEEP_LEGAL_UNDRAWN_SUSPEND_FUNDING'}),charge,recovery,{...x,id:'x2',supersedes:'x',recordedAt:late}]);
  const b=view(e),f=b.accounting[0].loanFacilities!.find(r=>r.instrumentId==='T')!;
  assert.equal(f.credit!.rights[0].lotId,id('B','T','x2'));assert.equal(f.credit!.retainedPrincipal,'1160');assert.equal(b.accounting[0].cash,'14600');
  e.apply(ev('a','LOAN_ACCRUE',after,{instrumentId:'T',confirmedInterest:'12',confirmedCommitmentFee:'0'}));
  e.apply(ev('i','LOAN_COLLECT',after,{instrumentId:'T',cashInterest:'12',commitmentFee:'0',confirmedCash:'12'}));
  assert.deepEqual([view(e,after).accounting[0].cash,view(e,after).accounting[0].income],['14612','12']);
});
test('6B2 externally named JSON-shaped ordinary funded acquisition is valid and retained in its lifetime book namespace',()=>{
  const key=id('other','U'),e=new AccountingEngine(assets);
  e.replay([prefix[0],prefix[1],draw(key,'100','99'),ev('paidEarly','LOAN_REPAY',start,{quantity:'100',confirmedCash:'100'})]);
  assert.ok(e.states.get('P')!.positions.get('L')!.corporateLotIds!.has(key));assert.equal(view(e).accounting[0].cash,'20001');
});
test('6B2 unordered source rows preserve acquisition-ordered cents, cash mapping, target lot order, all public rows and later dependent disposals',()=>{
  const ordered=new AccountingEngine(assets),permuted=new AccountingEngine(assets);
  ordered.replay([...prefix,x,lotSale,settle,repay]);
  const shuffled={...x,cashAllocations:[...x.cashAllocations!].reverse(),exchangeLegs:x.exchangeLegs!.map(leg=>({...leg,allocations:[...leg.allocations].reverse()}))};
  permuted.replay([...prefix,shuffled,lotSale,settle,repay]);
  assert.deepEqual(view(permuted),view(ordered));
  const c=new AccountingEngine(assets);c.replay(prefix);
  const base={...x,confirmedCash:'1',confirmedTotalFairValue:'1.01',cashAllocations:[{sourceLotId:'A',cashAmount:'1'}]};
  const leg={...x.exchangeLegs![0],quantity:'0.002',unitFairPrice:'5',fairValue:'0.01',allocations:[
    {sourceLotId:'B',quantity:'0.001',fairValue:'0.01'},{sourceLotId:'A',quantity:'0.001',fairValue:'0'}]};
  assert.throws(()=>c.apply({...base,exchangeLegs:[{...leg,allocations:leg.allocations.map((r,n)=>({...r,fairValue:n?'0.01':'0'}))}]}));
  c.apply({...base,exchangeLegs:[leg]});
  assert.deepEqual(view(c).openTaxLots.map(r=>[r.sourceLotId,r.remainingCleanCostBasis]),[['A','0'],['B','0.01']]);
});
