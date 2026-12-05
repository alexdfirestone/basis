import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AccountingEngine} from '../src/core/engine.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {absBuckets,normalizeAbsStatement,type AbsClassLine,type AbsStatement,type AbsTerms} from '../src/instruments/abs-class.js';
import {reportBundle} from '../src/reports/bundle.js';
import {ledgerHistory} from '../src/reports/ledger-history.js';
import {AccountingService} from '../src/api/service.js';
import {EventStore} from '../src/api/store.js';
import {makeServer} from '../src/api/server.js';
import {D} from '../src/core/money.js';
const opening='2024-01-24',record='2024-02-14',due='2024-02-15',actual='2024-02-16',kb='2024-03-01T12:00:00Z';
const period={periodId:'2024-02',recordDate:record,effectDate:due,dueDate:due};
const doc='2ac06af14127198d9c4cb66bcc76f8785e2128468e736527ddf767a08a30f951';
function instrument(id:string,original:string):Instrument {return {id,assetClass:'abs-class',name:id,currency:'USD',absTerms:{profile:'DECLARED_USD_ABS_CLASS_V1',trustId:'MBART-2024-1',classId:id,originalIssueFace:original,openingClassBalance:original,openingDate:opening,displayedFactorScale:6,accruedQuoteKey:'AI:'+id,periods:[period]}};}
const a1=instrument('A-1','295700000'),a2=instrument('A-2A','244500000'),assets=[a1,a2];
const line=(classId:string,originalClassFace:string,closingClassBalance:string,classPrincipal:string,classInterest:string,displayedFactor:string):AbsClassLine=>({
  classId,originalClassFace,openingClassBalance:originalClassFace,closingClassBalance,classPrincipal,classInterest,displayedFactor,displayedFactorScale:6});
const amounts=['2432431.41','0','3183923.08','0','0','90199458.36','0','0','17105241.01'];
const full:AbsStatement={trustId:'MBART-2024-1',totalAvailableFunds:'112921053.86',dispositions:absBuckets.map((bucket,k)=>({ordinal:k+1,bucket,amount:amounts[k]})),
  classes:[line('A-1','295700000','205500541.64','90199458.36','0','0.694963'),line('A-2A','244500000','244500000','0','721682.50','1'),
    line('A-2B','244500000','244500000','0','853904.30','1'),line('A-3','476600000','476600000','0','1334480','1'),line('A-4','98010000','98010000','0','273856.28','1')]};
const ev=(id:string,type:AccountingEvent['type'],date:string,instrumentId:string|undefined,fields:Partial<AccountingEvent>={}):AccountingEvent=>({id,type,effectiveDate:date,recordedAt:date+'T15:00:00Z',portfolioId:'P',...(instrumentId?{instrumentId}:{}),...fields});
const cap=ev('fund','DEPOSIT',opening,undefined,{amount:'600000000'});
function routine(i:Instrument,pr:string,ii:string):AccountingEvent[]{
  const id=i.id,quantity=i.absTerms!.originalIssueFace,periodId=period.periodId;
  return [ev('buy'+id,'STRUCTURED_BUY',opening,id,{quantity,price:'100',settlementAccrued:'0',confirmedCash:quantity}),
    ev('record'+id,'STRUCTURED_REGISTER',record,id,{periodId,registeredQuantity:quantity}),
    ev('notice'+id,'ABS_NOTICE',record,id,{periodId,statementId:'February 2024',evidenceHash:doc,determinationDate:'2024-02-13',trustStatement:structuredClone(full)}),
    ev('effect'+id,'STRUCTURED_EFFECT',due,id,{periodId,registerId:'record'+id,noticeId:'notice'+id,confirmedPrincipal:pr,confirmedInterest:ii}),
    ev('pay'+id,'STRUCTURED_RECEIPT',actual,id,{periodId,effectId:'effect'+id,confirmedCash:new D(pr).add(ii).toFixed()})];
}
const aa=routine(a1,'90199458.36','0'),bb=routine(a2,'0','721682.5'),events=[cap,...aa,...bb];
const marks={'A-1':'100','AI:A-1':'0','A-2A':'100','AI:A-2A':'0'};
function bundle(e:AccountingEngine,date:string,prices:Record<string,string>=marks){
  const b=reportBundle(e.states.values(),e.instruments,e.modules,prices,date);assert.ok(b.lotReconciliation.every(r=>r.reconciled));return b;
}
test('6C2 actual February 2024 Mercedes trust waterfall and class cash, 17.46 displayed factor discrepancy, exact native cost, holdings and return',()=>{
  const e=new AccountingEngine(assets);e.replay(events,{asOf:record});
  const before=bundle(e,record);assert.equal(before.accounting[0].cash,'59800000');assert.equal(before.accounting[0].nav,'600000000');
  e.replay(events,{asOf:due});const mid=bundle(e,due),r=mid.accounting[0];
  assert.deepEqual([r.cash,r.marketValue,r.costBasis,r.receivable,r.realizedPnl,r.unrealizedPnl,r.income,r.nav],['59800000','450000541.64','450000541.64','90921140.86','0','0','721682.5','600721682.5']);
  assert.deepEqual(mid.holdings.map(r=>[r.instrumentId,r.originalFace,r.currentPrincipal]),[['A-1','295700000','205500541.64'],['A-2A','244500000','244500000']]);
  const first=r.structuredSecurities![0],facts=first.periods[0].notice!.facts;assert.ok('heldClass' in facts);assert.equal(facts.displayBalanceDifference,'17.46');
  assert.equal(facts.displayImpliedClassBalance,'205500559.1');assert.equal(facts.heldClass.closingClassBalance,'205500541.64');assert.equal(facts.trustStatement.dispositions.length,9);
  assert.equal(first.factorRole,'ROUNDED_DISPLAY_ONLY');assert.equal(first.currentPrincipal,'205500541.64');
  const row=first.periods[0].effect!.lotAllocations[0];assert.equal(row.declaredClassPrincipal,'90199458.36');assert.equal(row.prepaid,undefined);assert.equal(row.scheduled,undefined);
  assert.equal(mid.incomeTaxLots[0].instrumentId,'A-2A');assert.equal(mid.basisAdjustments[0].adjustment,'-90199458.36');assert.equal(mid.disposalTaxLots.length,0);
  e.replay(events);const after=bundle(e,actual);assert.deepEqual([after.accounting[0].cash,after.accounting[0].receivable,after.accounting[0].nav],['150721140.86','0','600721682.5']);
  const h=ledgerHistory(assets,events,{flowTiming:'end-of-day',checkpoints:[{date:opening,prices:marks},{date:actual,prices:marks}]});
  assert.equal(h.timeWeightedReturn,new D('721682.5').div('600000000').toDP(48).toFixed());
});
test('6C2 partial position invoice dollars and interim AI evaluate exact issuer denominator before any rounded or repeating current principal',()=>{
  const i=instrument('THIRD','3');i.absTerms={...i.absTerms!,openingClassBalance:'1'};
  const e=new AccountingEngine([i]);e.replay([ev('fund','DEPOSIT',opening,undefined,{amount:'1'}),ev('b','STRUCTURED_BUY',opening,i.id,{quantity:'1',price:'4.50',settlementAccrued:'0',confirmedCash:'0.02'})]);
  const b=bundle(e,opening,{THIRD:'4.5','AI:THIRD':'7.5'}),r=b.accounting[0];
  assert.deepEqual([r.cash,r.costBasis,r.marketValue,r.accruedIncome,r.nav],['0.98','0.02','0.015','0.025','1.02']);
  assert.equal(b.openTaxLots[0].currentPrincipal,'0.33333333333333333333333333');
  assert.equal(r.structuredSecurities![0].currentClassBalance,'1');assert.equal(r.structuredSecurities![0].originalClassFace,'3');
  assert.throws(()=>e.apply(ev('oops','STRUCTURED_SELL',opening,i.id,{quantity:'1',price:'4.5',settlementAccrued:'0',confirmedCash:'0.01'})));
  e.apply(ev('sold','STRUCTURED_SELL',opening,i.id,{quantity:'1',price:'4.5',settlementAccrued:'0',confirmedCash:'0.02'}));assert.equal(bundle(e,opening,{}).accounting[0].nav,'1');
});
test('6C2 coherent trust correction must include sibling held classes, scopes cannot hide a different common print',()=>{
  const dir=mkdtempSync(join(tmpdir(),'abs-scope-')),path=join(dir,'books.sqlite');let store=new EventStore(path);
  const q=(e:AccountingEvent)=>({...e,portfolioId:'Q'}),second=[q({...cap,id:'fund-Q',amount:'244500000'}),...bb.map(q)];
  try{
    store.appendInstruments(assets);let service=new AccountingService(store);
    const canonical=structuredClone(bb[2].trustStatement!);canonical.classes.reverse();canonical.classes[0].classInterest='273856.280';
    service.appendEvents([cap,...aa,...second.map(e=>e.id===bb[2].id?{...e,trustStatement:canonical}:e)]);
    const truth=structuredClone(full);truth.dispositions[0].amount='2432430.41';truth.dispositions[8].amount='17105242.01';
    const revise=(e:AccountingEvent,when:string):AccountingEvent=>({...e,id:e.id+'-v2',supersedes:e.id,recordedAt:when,
      ...(e.trustStatement?{trustStatement:truth,evidenceHash:'c'.repeat(64)}:{})});
    const early=aa.slice(2).map(e=>revise(e,kb)),later=second.slice(3).map(e=>revise(e,'2024-03-03T12:00:00Z'));
    const old=store.revisionToken();assert.throws(()=>service.appendEvents(early),/Conflicting common ABS/);assert.equal(store.revisionToken(),old);
    service.appendEvents([...early,...later]);
    const get=(knownAt?:string)=>JSON.parse(service.reportJson('bundle',{asOf:actual,knownAt,prices:marks,includeJournals:true,portfolioIds:['P']}));
    const oldView=get('2024-02-28T12:00:00Z'),final=get();assert.equal(oldView.accounting[0].cash,final.accounting[0].cash);
    assert.throws(()=>get('2024-03-02T12:00:00Z'),/Conflicting common ABS/);
    assert.throws(()=>service.ledgerHistoryJson({portfolioIds:['P'],knownAt:'2024-03-02T12:00:00Z',flowTiming:'end-of-day',checkpoints:[{date:opening,prices:marks},{date:actual,prices:marks}]}),/Conflicting common ABS/);
    assert.equal(final.accounting[0].structuredSecurities[0].periods[0].notice.facts.trustStatement.dispositions[0].amount,'2432430.41');
    store.close();store=new EventStore(path);service=new AccountingService(store);assert.deepEqual(get(),final);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
test('6C2 integer display zero still leaves real class principal and market, then terminal effect releases every exact remaining cent',()=>{
  const next={periodId:'2024-03',recordDate:'2024-03-14',effectDate:'2024-03-15',dueDate:'2024-03-15'};
  const i=instrument('Tiny','10000000');i.absTerms={...i.absTerms!,openingClassBalance:'1',periods:[period,next]};
  const statement=(begin:string,end:string,principal:string):AbsStatement=>({trustId:full.trustId,totalAvailableFunds:principal,
    dispositions:absBuckets.map((bucket,k)=>({ordinal:k+1,bucket,amount:k===5?principal:'0'})),classes:[{...line('Tiny','10000000',end,principal,'0','0'),openingClassBalance:begin}]});
  const e=new AccountingEngine([i]);e.replay([ev('fund','DEPOSIT',opening,undefined,{amount:'2'}),ev('buy','STRUCTURED_BUY',opening,'Tiny',{quantity:'10000000',price:'100',settlementAccrued:'0',confirmedCash:'1'})]);
  for(const [k,sch] of [period,next].entries()){
    const cls=k?statement('0.01','0','0.01'):statement('1','0.01','0.99'),pr=k?'0.01':'0.99';
    e.apply(ev('r'+k,'STRUCTURED_REGISTER',sch.recordDate,'Tiny',{periodId:sch.periodId,registeredQuantity:'10000000'}));
    e.apply(ev('n'+k,'ABS_NOTICE',sch.recordDate,'Tiny',{periodId:sch.periodId,statementId:sch.periodId,evidenceHash:doc,trustStatement:cls}));
    e.apply(ev('e'+k,'STRUCTURED_EFFECT',sch.effectDate,'Tiny',{periodId:sch.periodId,noticeId:'n'+k,registerId:'r'+k,confirmedPrincipal:pr,confirmedInterest:'0'}));
    const r=bundle(e,sch.effectDate,k?{}:{Tiny:'100','AI:Tiny':'0'}).accounting[0];
    assert.deepEqual([r.costBasis,r.marketValue,r.receivable,r.nav,r.structuredSecurities![0].originalFace],k?['0','0','0.01','2','0']:['0.01','0.01','0.99','2','10000000']);
    if(!k)assert.throws(()=>bundle(e,sch.effectDate,{}));e.apply(ev('cash'+k,'STRUCTURED_RECEIPT',sch.dueDate,'Tiny',{periodId:sch.periodId,effectId:'e'+k,confirmedCash:pr}));
  }
  assert.equal(bundle(e,'2024-04-01',{}).accounting[0].cash,'2');
});
test('6C2 trust and class financial rows, zero/order requirements and incompatible class terms reject before any state change',()=>{
  const e=new AccountingEngine(assets);e.replay([cap,aa[0],aa[1]]);const frozen=structuredClone(e.states.get('P'));
  const bad:( (s:AbsStatement)=>void )[]=[
    s=>{s.trustId='other'},s=>{s.classes=[]},s=>{s.dispositions.pop()},s=>{s.dispositions[1].ordinal=1},s=>{s.dispositions[1].bucket='SERVICING'},
    s=>{s.totalAvailableFunds='112921053.85'},s=>{s.classes.push({...s.classes[0]})},s=>{s.classes[0].openingClassBalance='295700000.01'},
    s=>{s.classes[1].closingClassBalance='244500001'},s=>{s.classes[0].classPrincipal='90199458.35'},s=>{s.classes[0].displayedFactor='0.694962'},
    s=>{s.classes[0].classInterest='0.01'},s=>{s.classes[0].displayedFactorScale=13},s=>{s.classes[0].classId=''},
    s=>{s.classes[0].classId='Missing'},s=>{s.classes[0].originalClassFace='295700000.01'},s=>{s.classes[0].displayedFactorScale=7},
    s=>{s.dispositions[5].amount='90199458.35';s.dispositions[8].amount='17105241.02'},s=>{s.classes[0].openingClassBalance='295699999.99';s.classes[0].closingClassBalance='205500541.63'},
    s=>{(s as any).fake='x'}];
  for(const change of bad){const trustStatement=structuredClone(full);change(trustStatement);assert.throws(()=>e.apply({...aa[2],trustStatement}));assert.deepEqual(e.states.get('P'),frozen);}
  const t=a1.absTerms!;for(const change of [{trustId:''},{classId:''},{openingClassBalance:'295700000.01'},{openingClassBalance:'0'},{periods:[]},{displayedFactorScale:1.3},{accruedQuoteKey:'FX:USD'},
    {accruedQuoteKey:a1.id},{periods:[period,{...period,periodId:'skipped',recordDate:'2024-04-02',effectDate:'2024-04-15',dueDate:'2024-04-15'}]},{profile:'other'}])
    assert.throws(()=>new AccountingEngine([{...a1,absTerms:{...t,...change} as AbsTerms}]));
  assert.throws(()=>new AccountingEngine([{...a1,absTerms:undefined}]));assert.throws(()=>new AccountingEngine([{...a1,currency:'EUR'}]));
  assert.throws(()=>e.apply({...aa[2],type:'STRUCTURED_NOTICE',trustStatement:undefined}));assert.throws(()=>e.apply({...aa[2],trustStatement:undefined}));
  const eq={id:'E',assetClass:'equity' as const,name:'E',currency:'USD'};assert.throws(()=>new AccountingEngine([{...eq,absTerms:t}]));
});
test('6C2 subportfolio holdings derive only their class share; reordered input class rows normalize without changing output',()=>{
  const e=new AccountingEngine(assets);const partial=aa.map(r=>({...r,...(r.type==='STRUCTURED_BUY'?{quantity:'295700',confirmedCash:'295700'}:{}),
    ...(r.type==='STRUCTURED_REGISTER'?{registeredQuantity:'295700'}:{}),...(r.type==='STRUCTURED_EFFECT'?{confirmedPrincipal:'90199.46'}:{}),...(r.type==='STRUCTURED_RECEIPT'?{confirmedCash:'90199.46'}:{})}));
  e.replay([cap,...partial]);const v=bundle(e,actual),r=v.accounting[0];assert.equal(r.marketValue,'205500.54164');assert.equal(r.costBasis,'205500.54164');assert.equal(r.realizedPnl,'0.00164');
  assert.equal(r.income,'0');assert.equal(r.cash,'599794499.46');assert.equal(r.nav,'600000000.00164');
  const first=normalizeAbsStatement(full,a1.absTerms!,a1.absTerms!.openingClassBalance);const shuffled=structuredClone(full);shuffled.classes.reverse();
  assert.deepEqual(normalizeAbsStatement(shuffled,a1.absTerms!,a1.absTerms!.openingClassBalance),first);
});
test('6C2 consecutive trusted vintages preserve original and prior class closing principal even for unheld notes and reversed validation order',async()=>{
  const {reconcileAbsVintages}=await import('../src/instruments/abs-class.js');
  const prior={trustStatement:normalizeAbsStatement(full,a1.absTerms!,a1.absTerms!.openingClassBalance).statement,statementId:'Feb',evidenceHash:doc,
    recordDate:record,effectDate:due,dueDate:due};
  const forward={...structuredClone(prior),statementId:'March',recordDate:'2024-03-14',effectDate:'2024-03-15',dueDate:'2024-03-15'};
  for(const c of forward.trustStatement.classes){c.openingClassBalance=c.closingClassBalance;c.classPrincipal='0';}
  reconcileAbsVintages(prior,forward,false);reconcileAbsVintages(forward,prior,false);
  const bad=structuredClone(forward);bad.trustStatement.classes[3].openingClassBalance='1';
  assert.throws(()=>reconcileAbsVintages(prior,bad,false),/Consecutive issuer/);
  assert.throws(()=>reconcileAbsVintages(prior,forward,true),/Conflicting/);
  reconcileAbsVintages(prior,{...bad,dueDate:'2024-06-15'},false);bad.trustStatement.trustId='other';reconcileAbsVintages(prior,bad,false);
  const e=new AccountingEngine([...assets,{id:'EQ',name:'Ordinary equity',currency:'USD',assetClass:'equity'}]);e.replay([cap,ev('eq','BUY',opening,'EQ',{quantity:'1',price:'1',settlementDate:opening}),...aa]);
  assert.equal(bundle(e,actual,{...marks,EQ:'1'}).accounting[0].marketValue,'205500542.64');
  const agency:Instrument={id:'M',assetClass:'agency-mbs',name:'pass-through',currency:'USD',structuredTerms:{profile:'AGENCY_MONTHLY_FACTOR_V1',originalIssueFace:'100',openingFactor:'1',openingDate:opening,
    accruedQuoteKey:'AI:M',annualCoupon:'0',lag:'55_DAY',periods:[{...period,startFactorMonth:'2024-01',endFactorMonth:'2024-02'}]}};
  const mixed=new AccountingEngine([agency,a1]);const wrong={...aa[2],instrumentId:'M'};assert.throws(()=>mixed.apply(wrong),/requires a declared class/);
  assert.throws(()=>mixed.apply(ev('bad','STRUCTURED_NOTICE',record,a1.id,{periodId:period.periodId,statementId:'x',evidenceHash:doc})),/requires a pass-through/);
});
test('6C2 full trust evidence and HTTP histories survive SQLite reopen and invalid sibling statement rolls back both corrected positions',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'abs-http-')),path=join(dir,'state.db');
  async function run(first:boolean){
    const store=new EventStore(path),server=makeServer(store);await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
    const url='http://127.0.0.1:'+String((server.address() as {port:number}).port);
    async function post(route:string,data:unknown){const q=await fetch(url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});return {code:q.status,body:await q.json() as any};}
    try{
      if(first){
        assert.equal((await post('/instruments',assets)).code,201);assert.equal((await post('/events',events)).code,201);
        const before=store.revisionToken();const mismatch=structuredClone(full);mismatch.classes[0].displayedFactor='0.694964';
        assert.equal((await post('/events',[{...aa[2],id:'bad',supersedes:aa[2].id,recordedAt:kb,trustStatement:mismatch}])).code,400);assert.equal(store.revisionToken(),before);
        const observations=Object.entries(marks).map(([key,value])=>({id:'quote'+key,key,value,kind:'PRICE',currency:'USD',source:'custodian',convention:key.startsWith('AI:')?'ACCRUED_PER_100_CURRENT_FACE':'PER_100_CURRENT_FACE',
          observedAt:actual+'T13:00:00Z',recordedAt:actual+'T13:00:00Z'}));
        assert.equal((await post('/market-data',observations)).code,201);
      }
      const v=await post('/reports/accounting',{asOf:actual,marketData:{source:'custodian',keys:Object.keys(marks),maxAgeDays:0},includeJournals:true});
      assert.equal(v.code,200);assert.equal(v.body.report.total.nav,'600721682.5');assert.equal(v.body.marketData.observations.length,4);
      const h=await post('/reports/ledger-history',{flowTiming:'end-of-day',checkpoints:[{date:opening,prices:marks},{date:actual,prices:marks}]});assert.equal(h.code,200);
      return {v,h};
    }finally{await new Promise<void>(done=>server.close(()=>done()));store.close();}
  }
  try{const saved=await run(true);assert.deepEqual(await run(false),saved);}finally{rmSync(dir,{recursive:true,force:true});}
});
test('6C2 generated integer-lattice class cash systematically differs from displayed factors and reconciles all six settled sale selectors',async()=>{
  const {absFixtures}=await import('../src/validation/abs-checks.js'),{evaluateExpansionFixture}=await import('../src/validation/expansion-checks.js');
  for(const f of absFixtures(1951,3))evaluateExpansionFixture(f);
});
test('6C2 frozen tiny ABS original face, owner cents, sub-cent basis release and credited legal-lot identity through four exact class paydowns',()=>{
  const periods=['02','03','04','05'].map(m=>({periodId:m,recordDate:'2024-'+m+'-14',effectDate:'2024-'+m+'-15',dueDate:'2024-'+m+'-15'}));
  const i=instrument('Tiny','100');i.absTerms={...i.absTerms!,periods};
  const e=new AccountingEngine([i]);e.replay([ev('fund','DEPOSIT',opening,undefined,{amount:'1'}),...['0.01','0.02'].map((q,k)=>ev('lot'+k,'STRUCTURED_BUY',opening,'Tiny',{quantity:q,price:'100',settlementAccrued:'0',confirmedCash:q}))]);
  const classes=['100','99','67','34','0'],paid=['0','0.01','0.01','0.01'],realized=['-0.0003','0.0001','0.0002','0'];
  for(const [k,p] of periods.entries()){
    const total=new D(classes[k]).sub(classes[k+1]).toFixed();
    const statement={trustId:full.trustId,totalAvailableFunds:total,dispositions:absBuckets.map((bucket,n)=>({ordinal:n+1,bucket,amount:n===5?total:'0'})),
      classes:[{...line('Tiny','100',classes[k+1],total,'0',new D(classes[k+1]).div(100).toFixed()),openingClassBalance:classes[k]}]};
    e.apply(ev('r'+k,'STRUCTURED_REGISTER',p.recordDate,'Tiny',{periodId:p.periodId,registeredQuantity:'0.03'}));
    e.apply(ev('n'+k,'ABS_NOTICE',p.recordDate,'Tiny',{periodId:p.periodId,statementId:p.periodId,evidenceHash:doc,trustStatement:statement}));
    e.apply(ev('fix'+k,'STRUCTURED_EFFECT',p.effectDate,'Tiny',{periodId:p.periodId,noticeId:'n'+k,registerId:'r'+k,confirmedPrincipal:paid[k],confirmedInterest:'0'}));
    const b=bundle(e,p.effectDate,k===3?{}:{Tiny:'100','AI:Tiny':'0'}),r=b.accounting[0];
    assert.deepEqual([r.receivable,r.realizedPnl,r.nav],[paid[k],realized[k],['0.9997','1.0001','1.0002','1'][k]]);
    const trace=r.structuredSecurities![0].periods[k].effect!.lotAllocations;
    const effectiveFaces=[['0.0099','0.0198'],['0.0067','0.0134'],['0.0034','0.0068'],['0','0']];
    assert.deepEqual(trace.map(l=>l.endingPrincipal),effectiveFaces[k]);
    assert.deepEqual(trace.map(l=>l.beginningPrincipal),k===0?['0.01','0.02']:effectiveFaces[k-1]);
    assert.deepEqual(trace.map(l=>[l.declaredClassPrincipal,l.endingBasis]),[
      ['0',['0.0099','0.0067','0.0034','0'][k]],[paid[k],['0.0198','0.0134','0.0068','0'][k]]]);
    e.apply(ev('cash'+k,'STRUCTURED_RECEIPT','2024-'+p.periodId+'-16','Tiny',{periodId:p.periodId,effectId:'fix'+k,confirmedCash:paid[k]}));
  }
  assert.equal(bundle(e,'2024-06-01',{}).accounting[0].cash,'1');
});
