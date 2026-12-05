import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {EventStore} from '../src/api/store.js';
import {makeServer} from '../src/api/server.js';
import type {MarketObservation} from '../src/core/market-data.js';

function quote(id:string,value:string,day='2025-01-02'):MarketObservation {
  return {id,key:'E',kind:'PRICE',currency:'USD',convention:'PER_UNIT',value,observedAt:day+'T16:00:00Z',recordedAt:day+'T17:00:00Z',source:'independent-fixture',evidenceHash:'a'.repeat(64)};
}
async function fixture(run:(store:EventStore,url:string)=>Promise<void>) {
  const dir=mkdtempSync(join(tmpdir(),'market-http-')),store=new EventStore(join(dir,'book.sqlite'));
  const server=makeServer(store,{readToken:'reader',writeToken:'writer'});
  try {
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    await run(store,`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));store.close();rmSync(dir,{recursive:true,force:true});}
}
async function post(url:string,route:string,body:unknown,token='writer') {
  const response=await fetch(url+route,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json() as any};
}
async function openBook(url:string) {
  assert.equal((await post(url,'/instruments',[{id:'E',assetClass:'equity',currency:'USD',name:'Example'}])).status,201);
  const events=[
    {id:'fund',portfolioId:'P',type:'DEPOSIT',effectiveDate:'2025-01-01',recordedAt:'2025-01-01T00:00:00Z',amount:'200'},
    {id:'buy',portfolioId:'P',type:'BUY',effectiveDate:'2025-01-01',recordedAt:'2025-01-01T00:00:01Z',instrumentId:'E',quantity:'2',price:'50',settlementDate:'2025-01-02'},
    {id:'settle',portfolioId:'P',type:'SETTLE',effectiveDate:'2025-01-02',recordedAt:'2025-01-02T00:00:00Z',tradeId:'buy'},
  ];
  assert.equal((await post(url,'/events',events)).status,201);
}
const selection={source:'independent-fixture',keys:['E'],maxAgeDays:0};

test('stored market marks drive reports with correction knowledge cutoffs and complete provenance',async()=>fixture(async(store,url)=>{
  await openBook(url);
  assert.equal((await post(url,'/market-data',[quote('q0','60')])).status,201);
  const input={asOf:'2025-01-02',marketData:selection};
  const original=await post(url,'/reports/accounting',input,'reader');assert.equal(original.status,200);
  assert.equal(original.body.report.total.nav,'220');assert.equal(original.body.marketData.observations[0].id,'q0');
  const audit=store.verifyIntegrity(),revision=store.revisionToken();
  assert.equal((await post(url,'/market-data',[{...quote('q1','65'),supersedes:'q0',recordedAt:'2025-01-04T12:00:00Z'}])).status,201);
  assert.notEqual(store.revisionToken(),revision);assert.equal(store.verifyIntegrity().entries,audit.entries+1);
  const current=await post(url,'/reports/accounting',input,'reader');assert.equal(current.body.report.total.nav,'230');assert.equal(current.body.marketData.observations[0].supersedes,'q0');
  const historical=await post(url,'/reports/accounting',{...input,knownAt:'2025-01-03T00:00:00Z'},'reader');
  assert.equal(historical.body.report.total.nav,'220');assert.equal(historical.body.marketData.observations[0].id,'q0');
  const explicit=await post(url,'/reports/accounting',{asOf:'2025-01-02',prices:{E:'65'}},'reader');assert.deepEqual(current.body.report,explicit.body);
}));

test('market writes are atomic and access-controlled; missing, stale, mismatched and ambiguous input rejects',async()=>fixture(async(store,url)=>{
  await openBook(url);
  assert.equal((await post(url,'/market-data',[quote('q0','60')],'reader')).status,401);
  const before=store.verifyIntegrity();
  assert.equal((await post(url,'/market-data',[quote('good','60'),{...quote('bad','60'),currency:'EUR'}])).status,400);
  assert.deepEqual(store.verifyIntegrity(),before);assert.equal(store.marketObservations().length,0);
  assert.equal((await post(url,'/market-data',[quote('q0','60')])).status,201);
  const after=store.verifyIntegrity();assert.equal((await post(url,'/market-data',[quote('q0','60')])).status,201);assert.deepEqual(store.verifyIntegrity(),after);
  for(const body of [
    {asOf:'2025-01-02',prices:{E:'60'},marketData:selection},
    {asOf:'2025-01-02',marketData:{...selection,source:'missing'}},
    {asOf:'2025-01-03',marketData:selection},
    {asOf:'2025-01-02',marketData:{...selection,keys:['E','E']}},
    {asOf:'2025-01-02',marketData:{...selection,maxAgeDays:undefined}},
  ])assert.equal((await post(url,'/reports/accounting',body,'reader')).status,400);
  const carried=await post(url,'/reports/accounting',{asOf:'2025-01-03',marketData:{...selection,maxAgeDays:1}},'reader');
  assert.equal(carried.status,200);assert.equal(carried.body.marketData.observations[0].ageDays,1);
  const old=await post(url,'/market-data/resolve',{asOf:'2025-01-02',knownAt:'2025-01-02T16:30:00Z',...selection},'reader');assert.equal(old.status,400);
}));

test('stored-mark historical reports preserve independent returns and revise with quote knowledge',async()=>fixture(async(store,url)=>{
  await openBook(url);
  assert.equal((await post(url,'/market-data',[quote('q-open','50','2025-01-01'),quote('q-close','60')])).status,201);
  const input={checkpoints:[{date:'2025-01-01',marketData:selection},{date:'2025-01-02',marketData:selection}],flowTiming:'end-of-day'};
  const stored=await post(url,'/reports/ledger-history/market-data',input,'reader');assert.equal(stored.status,200);
  const explicit=await post(url,'/reports/ledger-history',{checkpoints:[{date:'2025-01-01',prices:{E:'50'}},{date:'2025-01-02',prices:{E:'60'}}],flowTiming:'end-of-day'},'reader');
  assert.deepEqual(stored.body.report,explicit.body);assert.equal(stored.body.marketData.length,2);
  assert.equal(stored.body.report.timeWeightedReturn,'0.1');
  assert.equal((await post(url,'/market-data',[{...quote('q-revision','65'),supersedes:'q-close',recordedAt:'2025-01-04T00:00:00Z'}])).status,201);
  const revised=await post(url,'/reports/ledger-history/market-data',input,'reader');assert.equal(revised.body.report.timeWeightedReturn,'0.15');
  const known=await post(url,'/reports/ledger-history/market-data',{...input,knownAt:'2025-01-03T00:00:00Z'},'reader');assert.equal(known.body.report.timeWeightedReturn,'0.1');
  assert.equal(store.verifyIntegrity().schemaVersion,4);
}));

test('market selection binds an explicit source per key without silent cross-source fallback',async()=>fixture(async(store,url)=>{
  await openBook(url);
  const fx:MarketObservation={id:'fx',key:'FX:EUR',kind:'FX',currency:'USD',convention:'USD_PER_UNIT',value:'1.2',observedAt:'2025-01-02T16:00:00Z',recordedAt:'2025-01-02T17:00:00Z',source:'FX-publisher'};
  assert.equal((await post(url,'/market-data',[quote('stock','60'),fx])).status,201);
  const request={asOf:'2025-01-02',keys:['E','FX:EUR'],source:{E:'independent-fixture','FX:EUR':'FX-publisher'},maxAgeDays:0};
  const resolved=await post(url,'/market-data/resolve',request,'reader');assert.equal(resolved.status,200);
  assert.deepEqual(resolved.body.prices,{E:'60','FX:EUR':'1.2'});assert.deepEqual(resolved.body.observations.map((row:any)=>row.source),['independent-fixture','FX-publisher']);
  for(const source of [{E:'independent-fixture'},{...request.source,unused:'x'},{...request.source,'FX:EUR':'independent-fixture'}])assert.equal((await post(url,'/market-data/resolve',{...request,source},'reader')).status,400);
}));

test('stored OTC quotes apply a signed USD clean PV once per LONG unit and preserve correction cutoffs',async()=>fixture(async(store,url)=>{
  const first='2025-01-02',instrument={id:'N',name:'NDF',currency:'USD',assetClass:'fx-forward',issueDate:first,maturityDate:'2025-01-10',
    otcTerms:{profile:'USD_SETTLED_NDF_V1',referenceCurrency:'EUR',settlementCurrency:'USD',referenceNotional:'1000',strikeRate:'1.25',
      quoteOrientation:'USD_PER_REFERENCE',fixingDate:'2025-01-09',paymentDate:'2025-01-10'}};
  const option={id:'O',name:'Cap',currency:'USD',assetClass:'otc-rate-option',issueDate:first,maturityDate:'2025-06-30',otcTerms:{
    profile:'USD_RATE_CAP_FLOOR_V1',optionStyle:'CAP',notional:'1000000',strikeRate:'0.02',fixedDayCount:'ACT/360',
    caplets:[{fixingDate:'2025-04-01',start:'2025-04-01',end:'2025-06-30',paymentDate:'2025-06-30',premiumPerUnit:'2'}]}};
  assert.equal((await post(url,'/instruments',[instrument,option])).status,201);
  const e={portfolioId:'P',effectiveDate:first,recordedAt:first+'T12:00:00Z'};
  assert.equal((await post(url,'/events',[{...e,id:'fund',type:'DEPOSIT',amount:'100'},{...e,id:'long',type:'OTC_OPEN',instrumentId:'N',side:'LONG',quantity:'3'},
    {...e,id:'short',type:'OTC_OPEN',instrumentId:'O',side:'SHORT',quantity:'2'}])).status,201);
  const q=(id:string,key:string,value:string)=>({...quote(id,value),key,convention:'USD_CLEAN_PV_PER_LONG_UNIT'});
  const before=store.verifyIntegrity();
  assert.equal((await post(url,'/market-data',[{...q('wrong','N','-7'),convention:'TOTAL_USD_PV'}])).status,400);
  assert.deepEqual(before,store.verifyIntegrity());
  assert.equal((await post(url,'/market-data',[q('n','N','-7'),q('o','O','3')])).status,201);
  const requested={asOf:first,marketData:{...selection,keys:['N','O']}};
  const v=await post(url,'/reports/accounting',requested,'reader');
  assert.equal(v.status,200);assert.deepEqual([v.body.report.total.cash,v.body.report.total.marketValue,v.body.report.total.nav],['104','-27','77']);
  assert.equal(v.body.marketData.observations.every((r:MarketObservation)=>r.convention==='USD_CLEAN_PV_PER_LONG_UNIT'),true);
  assert.equal((await post(url,'/market-data',[{...q('correct','N','-5'),supersedes:'n',recordedAt:'2025-01-03T12:00:00Z'}])).status,201);
  assert.equal((await post(url,'/reports/accounting',requested,'reader')).body.report.total.nav,'83');
  assert.equal((await post(url,'/reports/accounting',{...requested,knownAt:first+'T23:59:59Z'},'reader')).body.report.total.nav,'77');
  assert.equal((await post(url,'/events',[{...e,id:'offset',type:'OTC_OPEN',instrumentId:'N',side:'SHORT',quantity:'3',
    recordedAt:'2025-01-04T12:00:00Z'}])).status,201);
  const offset=await post(url,'/reports/accounting',requested,'reader');
  assert.equal(offset.body.report.total.nav,'98');
  const gross=offset.body.report.portfolios[0].otcLots.filter((r:{instrumentId:string})=>r.instrumentId==='N');
  assert.deepEqual(gross.map((r:{side:string;cleanFairValueUsd:string})=>[r.side,r.cleanFairValueUsd]),[['LONG','-15'],['SHORT','15']]);
}));
