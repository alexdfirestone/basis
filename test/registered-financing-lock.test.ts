import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {AccountingEngine} from '../src/core/engine.js';
import type {AccountingEvent,Instrument} from '../src/core/types.js';
import {reportBundle} from '../src/reports/bundle.js';
import {AccountingService} from '../src/api/service.js';
import {EventStore} from '../src/api/store.js';

interface Fixture {id:string;instruments:Instrument[];baseline:AccountingEvent[];bad:AccountingEvent;asOf:string}
const fixtures=JSON.parse(readFileSync(new URL('../../test/fixtures/registered-financing-lock.json',import.meta.url),'utf8')).cases as Fixture[];
const prices={S:'30',T:'10',B:'10',R:'0'};
const split:AccountingEvent={id:'split',type:'SECURITY_ACTION',portfolioId:'P',instrumentId:'S',effectiveDate:'2025-01-05',recordedAt:'2025-01-05T12:00:00Z',declarationId:'register',action:{kind:'SPLIT',ratio:'1.5',cilPrice:'0'}};
const repo:Instrument={id:'R',name:'Registered-share collateral repo',assetClass:'repo',currency:'USD',repoProfile:'SECURED_REPO_ACT_360_V1',repoSide:'BORROW',principal:'10',fixedRate:'0',issueDate:'2025-01-04',maturityDate:'2025-01-20',collateralInstrumentId:'S',collateralQuantity:'1'};
const repoFixture:Fixture={...fixtures[0],id:'registered-source-repo',instruments:[...fixtures[0].instruments,repo],bad:{id:'bad-repo',type:'REPO_FINANCE_OPEN',portfolioId:'P',instrumentId:'R',contractId:'repo',allocationId:'repo-collateral',counterpartyId:'bank',effectiveDate:'2025-01-04',recordedAt:'2025-01-04T12:00:00Z',settlementDate:'2025-01-04',fundingProfile:'PREFUNDED_ONLY',settlementProfile:'GROSS_V1',haircut:'0',lotId:fixtures[0].bad.lotId}};

test('fractional split cash disposal retains the original loan exchange lineage and exact remaining basis',()=>{
 const c=fixtures[0],engine=new AccountingEngine(c.instruments);engine.replay(c.baseline);
 const original=structuredClone(engine.states.get('P')!.positions.get('S')!.lots[0].exchangeLineage);
 engine.apply({...split,action:{kind:'SPLIT',ratio:'1.25',cilPrice:'20'}});
 const b=reportBundle(engine.states.values(),engine.instruments,engine.modules,{...prices,S:'24'},'2025-01-05');
 const a=b.accounting.find(r=>r.portfolioId==='P')!;
 assert.deepEqual([a.cash,a.costBasis,a.realizedPnl,a.nav],['910','48','-42','958']);
 const disposal=b.disposalTaxLots.find(r=>r.method==='CASH_IN_LIEU')!;
 assert.deepEqual([disposal.quantity,disposal.cost,disposal.proceeds,disposal.realizedPnl],['0.5','12','10','-2']);
 assert.deepEqual(disposal.exchangeLineage,original);assert.equal(disposal.exchangeLineage!.sourceLotId,'draw');
 const lot=b.openTaxLots.find(r=>r.portfolioId==='P')!;
 assert.deepEqual([lot.remainingQuantity,lot.remainingCleanCostBasis],['2','48']);
 assert.deepEqual([lot.exchangeEventId,lot.sourceInstrumentId,lot.targetInstrumentId,lot.exchangeSourceLotId],['x','L','S','draw']);
 assert.deepEqual(engine.states.get('P')!.positions.get('S')!.lots[0].exchangeLineage,original);
});

for(const c of [...fixtures,repoFixture]){
 test(c.id+' rejects without changing holdings, lineage, journals or financing; delivered shares remain usable',()=>{
  const engine=new AccountingEngine(c.instruments,{financingAudit:true});engine.replay(c.baseline);
  const before=structuredClone(engine.states),bundle=reportBundle(engine.states.values(),engine.instruments,engine.modules,prices,c.asOf,{includeFinancing:true});
  assert.throws(()=>engine.apply(c.bad),/locked register/);
  assert.deepEqual(engine.states,before);
  assert.deepEqual(reportBundle(engine.states.values(),engine.instruments,engine.modules,prices,c.asOf,{includeFinancing:true}),bundle);
  const delivered=new AccountingEngine(c.instruments.map(i=>i.id==='R'?{...i,issueDate:'2025-01-05'}:i),{financingAudit:true});
  delivered.replay([...c.baseline,split]);
  const deliveredLot=delivered.states.get('P')!.positions.get('S')!.lots[0];
  assert.equal(deliveredLot.quantity,'3');assert.equal(deliveredLot.cost,'60');
  const beforeDeliveryFinance=reportBundle(delivered.states.values(),delivered.instruments,delivered.modules,prices,'2025-01-05',{includeFinancing:true});
  delivered.apply({...c.bad,id:'valid-delivered',effectiveDate:'2025-01-05',recordedAt:'2025-01-05T12:00:00Z',settlementDate:'2025-01-05',lotId:deliveredLot.id});
  const afterDeliveryFinance=reportBundle(delivered.states.values(),delivered.instruments,delivered.modules,prices,'2025-01-05',{includeFinancing:true});
  assert.deepEqual(afterDeliveryFinance.openTaxLots,beforeDeliveryFinance.openTaxLots);
  assert.deepEqual(afterDeliveryFinance.accounting.map(a=>a.nav),beforeDeliveryFinance.accounting.map(a=>a.nav));
 });
 test(c.id+' rolls back a multi-portfolio write and remains unchanged after cold reopen',()=>{
  const dir=mkdtempSync(join(tmpdir(),'registered-finance-')),path=join(dir,'book.sqlite');let store=new EventStore(path);
  try{
   store.appendInstruments(c.instruments);const service=new AccountingService(store);service.appendEvents(c.baseline);
   const query={asOf:c.asOf,prices,includeJournals:true,includeFinancing:true},before=service.reportJson('bundle',query),revision=store.revisionToken(),rows=store.events(),audit=store.verifyIntegrity();
   const prefix:AccountingEvent={id:'unrelated-prefix',portfolioId:'Q',type:'DEPOSIT',amount:'1',effectiveDate:c.asOf,recordedAt:c.asOf+'T12:00:00Z'};
   assert.throws(()=>service.appendEvents([prefix,c.bad]),/locked register/);
   assert.equal(store.revisionToken(),revision);assert.deepEqual(store.events(),rows);assert.deepEqual(store.verifyIntegrity(),audit);assert.equal(service.reportJson('bundle',query),before);
   store.close();store=new EventStore(path);
   assert.deepEqual(store.events(),rows);assert.deepEqual(store.verifyIntegrity(),audit);assert.equal(new AccountingService(store).reportJson('bundle',query),before);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
 });
}
