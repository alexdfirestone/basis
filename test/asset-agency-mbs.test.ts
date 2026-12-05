import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import type {Instrument,AccountingEvent} from '../src/core/types.js';
import {reportBundle} from '../src/reports/bundle.js';
import {ledgerHistory} from '../src/reports/ledger-history.js';
import {D} from '../src/core/money.js';
import {EventStore} from '../src/api/store.js';
import {AccountingService} from '../src/api/service.js';
import {makeServer} from '../src/api/server.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {agencyModule} from '../src/instruments/structured.js';
const opening='2024-03-25',record='2024-03-31',effect='2024-04-25',paid='2024-04-26',later='2024-05-05T12:00:00Z';
const terms={profile:'AGENCY_MONTHLY_FACTOR_V1' as const,originalIssueFace:'10000',openingFactor:'0.90',openingDate:opening,accruedQuoteKey:'AI:U',annualCoupon:'0.06',lag:'55_DAY' as const,
  periods:[{periodId:'Apr',recordDate:record,effectDate:effect,dueDate:effect,startFactorMonth:'2024-03',endFactorMonth:'2024-04'}]};
const security:Instrument={id:'U',assetClass:'agency-mbs',name:'Synthetic pass-through',currency:'USD',structuredTerms:terms};
function ev(id:string,type:AccountingEvent['type'],effectiveDate:string,fields:Partial<AccountingEvent>={}):AccountingEvent {
  return {id,type,portfolioId:'P',effectiveDate,recordedAt:effectiveDate+'T12:00:00Z',...(type==='DEPOSIT'?{}:{instrumentId:'U'}),...fields};
}
const cap=ev('capital','DEPOSIT',opening,{amount:'15000'});
const purchase=(id:string,quantity:string,confirmedCash:string)=>ev(id,'STRUCTURED_BUY',opening,{quantity,price:'98',settlementAccrued:'0',confirmedCash});
const a=purchase('A','4000','3528'),b=purchase('B','6000','5292');
const registered=ev('r','STRUCTURED_REGISTER',record,{periodId:'Apr',registeredQuantity:'10000'});
const notice=ev('n','STRUCTURED_NOTICE',record,{periodId:'Apr',statementId:'synthetic-Apr',evidenceHash:'a'.repeat(64),publishedAt:'2024-04-04T13:00:00Z',recordedAt:'2024-04-05T14:00:00Z',
  openingFactor:'0.90',endingFactor:'0.87',startFactorMonth:'2024-03',endFactorMonth:'2024-04',scheduledPrincipal:'100',prepaidPrincipal:'200',declaredInterest:'45'});
const fixed=ev('f','STRUCTURED_EFFECT',effect,{periodId:'Apr',noticeId:'n',registerId:'r',confirmedPrincipal:'300',confirmedInterest:'45'});
const cash=ev('c','STRUCTURED_RECEIPT',paid,{periodId:'Apr',effectId:'f',confirmedCash:'345'});
const P=[cap,a,b,registered,notice,fixed,cash];
const prices=(clean='100',ai='0')=>({U:clean,'AI:U':ai});
const bundle=(e:AccountingEngine,d:string,quotes:Record<string,string>=prices())=>{const v=reportBundle(e.states.values(),e.instruments,e.modules,quotes,d);assert.ok(v.lotReconciliation[0].reconciled);return v;};
test('6C1 GSE book P notice after record then effect, late receipt, original face and prepayment/earned-interest waterfall',()=>{
  const e=new AccountingEngine([security]);e.replay(P,{asOf:opening});assert.equal(bundle(e,opening).accounting[0].nav,'15180');
  e.replay(P,{asOf:record,knownAt:'2024-04-04T23:59:00Z'});const early=bundle(e,record,prices('100','0.50')).accounting[0];
  assert.equal(early.nav,'15225');assert.equal(early.structuredSecurities![0].periods[0].notice,undefined);
  e.replay(P,{asOf:'2024-04-24',knownAt:'2024-04-05T14:00:00Z'});const pre=bundle(e,'2024-04-24',prices('100','0.50'));
  assert.deepEqual([pre.accounting[0].nav,pre.accounting[0].cash,pre.accounting[0].receivable,pre.accounting[0].accruedIncome],['15225','6180','0','45']);
  assert.deepEqual(pre.openTaxLots.map(l=>l.accruedMarketValue),['18','27']);
  e.replay(P,{asOf:effect});const mid=bundle(e,effect),r=mid.accounting[0],s=r.structuredSecurities![0];
  assert.deepEqual([r.cash,r.marketValue,r.costBasis,r.realizedPnl,r.income,r.unrealizedPnl,r.receivable,r.nav],['6180','8700','8526','6','45','174','345','15225']);
  assert.deepEqual([s.originalFace,s.currentPrincipal,s.factor,s.periods[0].notice!.facts.statementId],['10000','8700','0.87','synthetic-Apr']);
  assert.deepEqual(mid.openTaxLots.map(l=>[l.originalFace,l.currentPrincipal,l.remainingCleanCostBasis,l.originalCleanCostBasis]),[['4000','3480','3410.4','3528'],['6000','5220','5115.6','5292']]);
  assert.deepEqual(s.periods[0].effect!.lotAllocations.map(l=>[l.scheduled,l.prepaid,l.interest,l.basisReleased,l.realized]),[['40','80','18','117.6','2.4'],['60','120','27','176.4','3.6']]);
  assert.deepEqual(mid.incomeTaxLots.map(l=>l.earnedIncome),['18','27']);assert.equal(mid.disposalTaxLots.length,0);
  e.apply(cash);assert.deepEqual([bundle(e,paid).accounting[0].cash,bundle(e,paid).accounting[0].receivable,bundle(e,paid,prices('97')).accounting[0].nav],['6525','0','14964']);
  const h=ledgerHistory([security],P,{flowTiming:'end-of-day',checkpoints:[{date:opening,prices:prices()},{date:effect,prices:prices()},{date:paid,prices:prices()}]});
  assert.equal(h.timeWeightedReturn,new D(3).div(1012).toDP(48).toFixed());
});
test('6C1 purchase and sale fees expense immediately at settled zero-accrued boundary, return and native lot fees reconcile',()=>{
  const events=[cap,{...a,fee:'1.20',confirmedCash:'3529.20'},{...b,fee:'1.80',confirmedCash:'5293.80'},...P.slice(3),
    ev('sell','STRUCTURED_SELL',paid,{price:'100',quantity:'4000',settlementAccrued:'0',fee:'2',confirmedCash:'3478',disposalMethod:'SPECIFIC',lotSelections:[{lotId:'A',quantity:'4000'}]})];
  const e=new AccountingEngine([security]);e.replay(events);
  const v=bundle(e,paid),r=v.accounting[0],sale=v.disposalTaxLots[0];
  assert.deepEqual([r.cash,r.nav,r.marketValue,r.costBasis,r.realizedPnl,r.unrealizedPnl,r.fees,r.income],['10000','15220','5220','5115.6','75.6','104.4','5','45']);
  assert.deepEqual([sale.proceeds,sale.realizedPnl,sale.fees,sale.acquisitionFees],['3480','69.6','2','1.2']);
  const h=ledgerHistory([security],events,{flowTiming:'end-of-day',checkpoints:[{date:opening,prices:prices()},{date:paid,prices:prices()}]});
  assert.equal(h.timeWeightedReturn,new D(43).div(15177).toDP(48).toFixed());
});
test('6C1 repeated factor and terminal due claims survive original-face close with no quote and delayed cash',()=>{
  const i={...security,structuredTerms:{...terms,periods:[...terms.periods,{periodId:'May',recordDate:'2024-04-30',effectDate:'2024-05-25',dueDate:'2024-05-25',startFactorMonth:'2024-04',endFactorMonth:'2024-05'}]}};
  const interestOnly={...notice,endingFactor:'0.90',scheduledPrincipal:'0',prepaidPrincipal:'0'};
  const stop=ev('m','STRUCTURED_NOTICE','2024-04-30',{...notice,id:'m',effectiveDate:'2024-04-30',recordedAt:'2024-05-04T10:00:00Z',periodId:'May',openingFactor:'0.90',endingFactor:'0',scheduledPrincipal:'5000',prepaidPrincipal:'4000',startFactorMonth:'2024-04',endFactorMonth:'2024-05'});
  const terminal=ev('f2','STRUCTURED_EFFECT','2024-05-25',{periodId:'May',noticeId:'m',registerId:'r2',confirmedPrincipal:'9000',confirmedInterest:'45'});
  const r2=ev('r2','STRUCTURED_REGISTER','2024-04-30',{periodId:'May',registeredQuantity:'10000'});
  const e=new AccountingEngine([i]);e.replay([cap,a,b,registered,interestOnly,{...fixed,confirmedPrincipal:'0'},stop,r2,terminal]);
  let r=bundle(e,'2024-05-26',{}).accounting[0];assert.deepEqual([r.cash,r.receivable,r.marketValue,r.costBasis,r.income,r.realizedPnl,r.nav],['6180','9090','0','0','90','180','15270']);
  e.apply({...cash,effectiveDate:'2024-05-29',recordedAt:'2024-05-29T10:00:00Z',confirmedCash:'45'});
  e.apply(ev('late','STRUCTURED_RECEIPT','2024-06-01',{periodId:'May',effectId:'f2',confirmedCash:'9045'}));
  r=bundle(e,'2024-06-20',{}).accounting[0];assert.equal(r.cash,'15270');assert.equal(r.receivable,'0');
});
test('6C1 vetted lag calendar 45/55 vs 75 day factor months, original issuer hash, own mark keys and strict canonical inputs',()=>{
  const lag75={...security,structuredTerms:{...terms,lag:'75_DAY' as const,periods:[{...terms.periods[0],startFactorMonth:'2024-02',endFactorMonth:'2024-03'}]}};
  const e=new AccountingEngine([lag75]);e.replay([cap,a,b,registered]);
  assert.throws(()=>e.apply(notice),/factor month/);e.apply({...notice,startFactorMonth:'2024-02',endFactorMonth:'2024-03',publishedAt:undefined,determinationDate:record});
  e.apply(fixed);assert.equal(bundle(e,effect).accounting[0].nav,'15225');
  for(const t of [{...terms,lag:'75_DAY' as const},{...terms,periods:[]},{...terms,periods:[terms.periods[0],terms.periods[0]]},{...terms,openingFactor:'0'},{...terms,openingFactor:'1.1'},
    {...terms,openingFactor:'0.123456789'},{...terms,accruedQuoteKey:'FX:EUR'},{...terms,accruedQuoteKey:'U'},{...terms,originalIssueFace:'0.001'}])assert.throws(()=>new AccountingEngine([{...security,structuredTerms:t}]));
  for(const i of [{...security,currency:'EUR'},{...security,name:undefined},{...security,extra:3}])assert.throws(()=>agencyModule.validate(i as any));
  assert.throws(()=>agencyModule.accruedInterest(security,'3',effect));assert.throws(()=>agencyModule.tradePrincipal(security,'3','100'));
  assert.throws(()=>agencyModule.marketValue(security,'-1','100',effect));assert.throws(()=>agencyModule.marketValue(security,'0.000000000000000000000000001','100',effect));
  assert.equal(agencyModule.marketValue(security,'0.00000000000000000000000001','95',effect),'0.0000000000000000000000000095');
});
test('6C1 shared security source truth across all portfolios, even scoped requests, with coherent final revisions and divergent intermediate knowledge',()=>{
  const q= (e:AccountingEvent):AccountingEvent=>({...e,id:'q-'+e.id,portfolioId:'Q',
    ...(e.noticeId?{noticeId:'q-'+e.noticeId}:{}),...(e.registerId?{registerId:'q-'+e.registerId}:{}),...(e.effectId?{effectId:'q-'+e.effectId}:{})});
  const sourceB={...notice,id:'n2',supersedes:'n',recordedAt:later,statementId:'updated-Apr',endingFactor:'0.86',prepaidPrincipal:'300'};
  const finalB={...fixed,id:'f2',supersedes:'f',recordedAt:later,confirmedPrincipal:'400'},paidB={...cash,id:'c2',supersedes:'c',recordedAt:later,confirmedCash:'445'};
  const events=[...P,...P.map(q)];
  const correctedQ=[sourceB,finalB,paidB].map(e=>({...q(e),supersedes:'q-'+e.supersedes,recordedAt:'2024-05-07T09:00:00Z'}));
  const dir=mkdtempSync(join(tmpdir(),'agency-scope-')),path=join(dir,'state.sqlite');let store=new EventStore(path);
  try{
    store.appendInstruments([security]);let service=new AccountingService(store);service.appendEvents(events);
    const report=(knownAt?:string)=>JSON.parse(service.reportJson('bundle',{asOf:paid,prices:prices(),knownAt,includeJournals:true,portfolioIds:['P']}));
    assert.equal(report().accounting[0].cash,'6525');const old=store.revisionToken();
    assert.throws(()=>service.appendEvents([sourceB,finalB,paidB]),/Conflicting common/);assert.equal(store.revisionToken(),old);
    service.appendEvents([sourceB,finalB,paidB,...correctedQ]);
    assert.equal(report().accounting[0].cash,'6625');assert.equal(report().accounting[0].marketValue,'8600');assert.equal(report().accounting[0].nav,'15225');
    assert.equal(report('2024-05-01T05:00:00Z').accounting[0].cash,'6525');
    for(const knownAt of ['2024-05-06T07:00:00Z','2024-05-06T10:00:00Z']){
      assert.throws(()=>report(knownAt),/Conflicting common/);
      assert.throws(()=>service.ledgerHistoryJson({knownAt,portfolioIds:['P'],flowTiming:'end-of-day',checkpoints:[{date:opening,prices:prices()},{date:paid,prices:prices()}]}),/Conflicting common/);
    }
    const saved=report();store.close();store=new EventStore(path);service=new AccountingService(store);assert.deepEqual(report(),saved);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
test('6C1 failed settled trade, cash shortfall, unverified accrual/receipt, missing or stale schedule and order checks are atomic',()=>{
  const e=new AccountingEngine([security]);e.replay([cap,a,b]);
  const frozen=structuredClone(e.states.get('P'));
  for(const change of [{...registered,registeredQuantity:'1'},{...notice,prepaidPrincipal:'201'},{...notice,declaredInterest:'44'},{...notice,evidenceHash:'fake'},
    {...notice,publishedAt:'2024-04-06T12:00:00Z'},{...notice,determinationDate:'2024-04-20'}, {...notice,openingFactor:'0.99'},{...notice,endingFactor:'0.99'},
    {...notice,periodId:'missing'},{...fixed},{...cash},{...a,id:'more',effectiveDate:record,settlementAccrued:'1'},
    {...a,id:'illegal',effectiveDate:'2024-03-27',recordedAt:'2024-03-27T12:00:00Z'},
    {...a,id:'over',quantity:'1',confirmedCash:'0.88'},{...a,id:'badCash',confirmedCash:'1'},
    {...a,id:'field',confirmedPrincipal:'7'},{...a,id:'before',effectiveDate:'2024-03-24'},ev('s','STRUCTURED_SELL',opening,{quantity:'1',price:'1',settlementAccrued:'0',fee:'10',confirmedCash:'9.99'}),
    ev('eq','BUY',opening,{instrumentId:'U',quantity:'1',price:'1',settlementDate:opening}),ev('wrong','STRUCTURED_BUY',opening,{instrumentId:'missing'})]){
    assert.throws(()=>e.apply(change));assert.deepEqual(e.states.get('P'),frozen);
  }
  const short=new AccountingEngine([security]);assert.throws(()=>short.apply(a),/Insufficient cash/);
  e.apply(registered);e.apply(notice);assert.throws(()=>e.apply({...notice,id:'dup'}));assert.throws(()=>e.apply({...registered,id:'dupR'}));
  assert.throws(()=>bundle(e,effect),/Missing structured remittance/);
  for(const field of [{noticeId:'bad'},{registerId:'bad'},{confirmedPrincipal:'3'},{confirmedInterest:'4'},{recordedAt:'2024-04-25T00:00:00Z',effectiveDate:'2024-04-24'}])assert.throws(()=>e.apply({...fixed,...field}));
  e.apply(fixed);assert.throws(()=>e.apply({...cash,effectiveDate:'2024-04-24'}));assert.throws(()=>e.apply({...cash,confirmedCash:'3'}));
  e.apply(cash);assert.throws(()=>e.apply({...cash,id:'copy'}));assert.throws(()=>bundle(e,'2024-07-01'),/schedule horizon/);
  assert.throws(()=>bundle(e,paid,{U:'100'}));assert.throws(()=>bundle(e,paid,{'AI:U':'0'}));assert.throws(()=>bundle(e,paid,prices('100','-0.01')));
});
test('6C1 typed clean and ex-claim accrued quotes, collision order across persistent catalog writes, compatible legacy AI ids and replay',()=>{
  const conflicts={id:'AI:U',assetClass:'equity' as const,currency:'USD',name:'Legacy'};
  for(const list of [[conflicts,security],[security,conflicts],[security,{...security,id:'V'}]])assert.throws(()=>new AccountingEngine(list),/collid|Duplicate/i);
  const differently={...security,structuredTerms:{...terms,accruedQuoteKey:'interest-U'}};
  const action=(id:string,key:string,convention:string,value:string)=>({id,key,convention,value,kind:'PRICE',currency:'USD',source:'custodian',observedAt:effect+'T10:00:00Z',recordedAt:effect+'T11:00:00Z'});
  const store=new EventStore(':memory:');
  try{
    store.appendInstruments([conflicts]);assert.throws(()=>store.appendInstruments([security]));store.appendInstruments([differently]);
    assert.throws(()=>store.appendInstruments([{...conflicts,id:'interest-U'}]));store.appendInstruments([differently]);
    for(const r of [action('wrong','U','PER_100_FACE','100'),action('wrong2','interest-U','PER_100_CURRENT_FACE','0.5'),action('neg','interest-U','ACCRUED_PER_100_CURRENT_FACE','-1')])assert.throws(()=>store.appendMarketObservations([r]));
    store.appendMarketObservations([action('s','U','PER_100_CURRENT_FACE','100'),action('i','interest-U','ACCRUED_PER_100_CURRENT_FACE','0.5'),action('legacy',conflicts.id,'PER_UNIT','9')]);
    const req={asOf:effect,keys:['U','interest-U',conflicts.id],source:'custodian',maxAgeDays:0};
    assert.equal(store.resolveMarketData(req).prices['interest-U'],'0.5');assert.throws(()=>store.resolveMarketData({...req,asOf:paid}),/Stale/);
  }finally{store.close();}
});
test('6C1 six voluntary settled disposal selectors around mandatory paydown and prior pooled election',async()=>{
  const {agencyFixtures}=await import('../src/validation/agency-checks.js'),{evaluateExpansionFixture}=await import('../src/validation/expansion-checks.js');
  const fixtures=agencyFixtures(191,3);assert.equal(fixtures.length,18);for(const f of fixtures)evaluateExpansionFixture(f);
});
test('6C1 tiny original-face and repeated fractional paydowns retain a lot whose USD principal entitlement rounds to zero in every month',()=>{
  const periods=['04','05','06','07','08'].map((m,k)=>({periodId:m,recordDate:['2024-03-31','2024-04-30','2024-05-31','2024-06-30','2024-07-31'][k],
    effectDate:'2024-'+m+'-25',dueDate:'2024-'+m+'-25',startFactorMonth:'2024-'+['03','04','05','06','07'][k],endFactorMonth:'2024-'+m}));
  const i={...security,structuredTerms:{...terms,originalIssueFace:'100',openingFactor:'1',annualCoupon:'0',periods}};
  const e=new AccountingEngine([i],{pooledAverageCostBooks:{P:['U']}});e.replay([{...cap,amount:'1'},{...purchase('A','0.01','0.01'),price:'100'},{...purchase('B','0.02','0.02'),price:'100'}]);
  const factors=['1','0.99','0.67','0.34','0','0'],claims=['0','0.01','0.01','0.01','0'],nav=['0.9997','1.0001','1.0002','1','1'];
  for(const [k,p] of periods.entries()){
    const term=k>=4,holder=term?'0':'0.03',principal=new D(factors[k]).sub(factors[k+1]).mul(100).toFixed();
    e.apply(ev('register'+k,'STRUCTURED_REGISTER',p.recordDate,{periodId:p.periodId,registeredQuantity:holder}));
    e.apply(ev('notice'+k,'STRUCTURED_NOTICE',p.recordDate,{periodId:p.periodId,statementId:p.periodId,evidenceHash:'b'.repeat(64),openingFactor:factors[k],endingFactor:factors[k+1],scheduledPrincipal:principal,
      prepaidPrincipal:'0',declaredInterest:'0',startFactorMonth:p.startFactorMonth,endFactorMonth:p.endFactorMonth}));
    e.apply(ev('fixed'+k,'STRUCTURED_EFFECT',p.effectDate,{periodId:p.periodId,registerId:'register'+k,noticeId:'notice'+k,confirmedPrincipal:claims[k],confirmedInterest:'0'}));
    const r=bundle(e,p.effectDate,k>=3?{}:prices()).accounting[0];assert.equal(r.nav,nav[k]);assert.equal(r.receivable,claims[k]);
    assert.equal(r.realizedPnl,['-0.0003','0.0001','0.0002','0','0'][k]);
    if(!term){
      const rows=r.structuredSecurities![0].periods[k].effect!.lotAllocations;
      assert.deepEqual(rows.map(l=>l.endingBasis),[['0.0099','0.0198'],['0.0067','0.0134'],['0.0034','0.0068'],['0','0']][k]);
      assert.deepEqual(rows.map(l=>l.basisReleased),[['0.0001','0.0002'],['0.0032','0.0064'],['0.0033','0.0066'],['0.0034','0.0068']][k]);
      assert.deepEqual(rows.map(l=>l.realized),[['-0.0001','-0.0002'],['-0.0032','0.0036'],['-0.0033','0.0034'],['-0.0034','0.0032']][k]);
      assert.equal(rows[0].scheduled,'0');
    }
    if(k===2){assert.equal(r.structuredSecurities![0].originalFace,'0.03');assert.equal(bundle(e,p.effectDate).openTaxLots[0].currentPrincipal,'0.0034');}
    e.apply(ev('paid'+k,'STRUCTURED_RECEIPT',p.dueDate,{periodId:p.periodId,effectId:'fixed'+k,confirmedCash:claims[k]}));
  }
  assert.equal(bundle(e,'2024-08-31',{}).accounting[0].cash,'1');
});
test('6C1 missing/changed ownership evidence, no-position observation, zero-AI and default disposal selectors, and pooled residual postings',()=>{
  const e=new AccountingEngine([security],{defaultDisposalMethod:'LIFO'});
  assert.throws(()=>e.apply({...a,effectiveDate:'2024-03-01'}),/before security/);
  assert.throws(()=>e.apply({...cap,periodId:'s'}),/Structured fields/);
  e.replay([cap,a,b]);assert.throws(()=>e.apply({...a,id:'accrued',settlementAccrued:'0.01'}),/Positive accrued/);
  e.apply(registered);e.apply(notice);
  const p=e.states.get('P')!.positions.get('U')!;p.structured!.periods[0].register!.lots[0].lotId='forged';
  assert.throws(()=>e.apply(fixed),/Changed registered/);
  p.structured!.periods[0].register!.lots[0].lotId='A';delete p.lots[0].income;
  e.apply(fixed);e.apply(cash);
  const sale=ev('dispose','STRUCTURED_SELL',paid,{quantity:'500',price:'100',settlementAccrued:'0',confirmedCash:'435'});
  e.apply(sale);assert.equal(bundle(e,paid).disposalTaxLots[0].lotId,'B');
  const pool=new AccountingEngine([security],{pooledAverageCostBooks:{P:['U']}});pool.replay(P);assert.throws(()=>pool.apply({...sale,disposalMethod:'FIFO'}),/Pooled/);
  const memory=new AccountingEngine([security],{retainDisposals:false,retainJournals:false});memory.replay([...P,sale]);assert.equal(bundle(memory,paid).accounting[0].nav,'15225');
  const empty=new AccountingEngine([security]);empty.replay([cap,notice]);assert.equal(bundle(empty,effect,{}).accounting[0].nav,'15000');
  const additional={...terms.periods[0],periodId:'May',recordDate:'2024-04-30',effectDate:'2024-05-25',dueDate:'2024-05-25',startFactorMonth:'2024-04',endFactorMonth:'2024-05'};
  const missing=new AccountingEngine([{...security,structuredTerms:{...terms,periods:[...terms.periods,additional]}}]);
  assert.throws(()=>missing.apply({...registered,periodId:'May',effectiveDate:'2024-04-30',recordedAt:'2024-04-30T12:00:00Z'}),/prior economic/);
});
test('6C1 one-quantum pooled residual on fractional disposal posts both lot adjustments and reconciles total sold clean basis',()=>{
  const i={...security,structuredTerms:{...terms,openingFactor:'1'}},e=new AccountingEngine([i],{pooledAverageCostBooks:{P:['U']}});
  e.replay([cap,...['100','100','200'].map((price,k)=>({...purchase('B'+k,'1',k===2?'2':'1'),price})),
    ev('sale','STRUCTURED_SELL',opening,{quantity:'0.5',price:'100',settlementAccrued:'0',confirmedCash:'0.50'})]);
  const r=bundle(e,opening);assert.equal(r.disposalTaxLots[0].cost,'0.666666666666666667');
  assert.deepEqual(r.basisAdjustments.filter(b=>b.eventId==='sale').map(b=>b.adjustment),['0.000000000000000001','-0.000000000000000001']);
  const other=new AccountingEngine([security]);other.replay([cap,a,b,registered]);other.states.get('P')!.positions.get('U')!.quantity='0';
  assert.throws(()=>bundle(other,effect,{}),/Missing structured/);
});
test('6C1 HTTP typed marks/cash/entitlements and history after reopen, atomic bad claim, old and new source visibility',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'agency-http-')),path=join(dir,'state.sqlite');
  async function run(fill:boolean){
    const store=new EventStore(path),server=makeServer(store);await new Promise<void>((done,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',done);});
    const url='http://127.0.0.1:'+String((server.address() as {port:number}).port);
    async function post(route:string,body:unknown){const q=await fetch(url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {code:q.status,body:await q.json() as any};}
    const observation=(id:string,key:string,convention:string,value:string)=>({id,key,convention,value,kind:'PRICE',currency:'USD',source:'supplier',observedAt:paid+'T10:00:00Z',recordedAt:paid+'T11:00:00Z'});
    try{
      if(fill){
        assert.equal((await post('/instruments',[security])).code,201);assert.equal((await post('/events',P.slice(0,5))).code,201);
        const revision=store.revisionToken();assert.equal((await post('/events',[fixed,{...cash,confirmedCash:'354'}])).code,400);assert.equal(store.revisionToken(),revision);
        assert.equal((await post('/events',[fixed,cash])).code,201);
        assert.equal((await post('/market-data',[observation('d','U','PER_100_CURRENT_FACE','97'),observation('a','AI:U','ACCRUED_PER_100_CURRENT_FACE','0.1')])).code,201);
      }
      const request={asOf:paid,marketData:{source:'supplier',keys:['U','AI:U'],maxAgeDays:0},includeJournals:true};
      const result=await post('/reports/accounting',request);assert.equal(result.code,200);assert.equal(result.body.report.total.nav,'14972.7');
      const hist=await post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:[{date:opening,prices:prices()},{date:paid,prices:prices('97','0.1')}]});assert.equal(hist.code,200);
      const lateRecord=await post('/reports/accounting',{asOf:record,knownAt:'2024-04-04T22:00:00Z',prices:prices('100','0.5')});assert.equal(lateRecord.code,200);
      assert.equal(lateRecord.body.portfolios[0].structuredSecurities[0].periods[0].notice,undefined);
      return {result,hist,lateRecord};
    }finally{await new Promise<void>(done=>server.close(()=>done()));store.close();}
  }
  try{const saved=await run(true);assert.deepEqual(await run(false),saved);}finally{rmSync(dir,{recursive:true,force:true});}
});
