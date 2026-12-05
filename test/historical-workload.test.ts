import assert from 'node:assert/strict';
import test from 'node:test';
import {AccountingEngine} from '../src/core/engine.js';
import {ledgerHistory} from '../src/reports/ledger-history.js';
import {generateHistoricalWorkload,validateHistoricalResult,validateHistoricalPositions,type HistoricalMarketData} from '../src/research/historical-workload.js';

const marketData:HistoricalMarketData={equity:{prices:[{date:'2022-01-03',close:'334.755'},{date:'2022-02-01',close:'310.005'},{date:'2022-03-01',close:'295.9999'}]},fx:[{date:'2022-01-03',usdPerEur:'1.13255'},{date:'2022-02-01',usdPerEur:'1.12345'},{date:'2022-03-01',usdPerEur:'1.12115'}]};
for(const shape of ['portfolios','breadth','turnover'] as const)for(const method of ['FIFO','LIFO','HIFO','LOFO','SPECIFIC'] as const)test(`mixed historical witness: ${shape}, ${method}, public marks and corrections`,()=>{
  const w=generateHistoricalWorkload({seed:73,shape,method,periods:4,units:shape==='turnover'?1:2,corrections:true,marketData});
  const result=ledgerHistory(w.instruments,w.events,w.input,w.options);
  assert.equal(validateHistoricalResult(w,result).status,'passed');
  const engine=new AccountingEngine(w.instruments,{...w.options,retainJournals:false,retainDisposals:false});engine.replay(w.events);
  assert.equal(validateHistoricalPositions(w,engine.states).status,'passed');
  assert.equal(new Set(w.instruments.map(x=>x.assetClass)).size,10);
  assert.equal(w.input.checkpoints[0].prices.E??w.input.checkpoints[0].prices['u0:E'],'334.76');
  assert.equal(w.input.checkpoints[0].prices['FX:EUR'],'1.1326');
  assert.equal(w.metadata.corrections,4*w.metadata.units);
});

test('literal multi-asset cash, carry and profit witness is frozen independently',()=>{
  const w=generateHistoricalWorkload({seed:0,shape:'portfolios',periods:1,turnover:1});
  // Opening equity is 10 @ 97, fund 10 @ 99.50, bond 99.90, EUR100 @1.18.
  // Midwindow: 35.05 realized, 22.50 unrealized, 11 income,3.15 net accrual.
  // Final: realized85.05, income18.30, unrealized13.10 plus100 external funding.
  assert.deepEqual(w.expected.checkpoints.map(s=>s.accounting.nav),['99994.9','100071.7','100216.45']);
  assert.deepEqual(w.expected.checkpoints.map(s=>s.accounting.realizedPnl),['0','35.05','85.05']);
  assert.deepEqual(w.expected.checkpoints.map(s=>s.accounting.income),['0','11','18.3']);
  assert.deepEqual(w.expected.checkpoints.map(s=>s.accounting.costBasis),['2070','2808','2079']);
  assert.deepEqual(w.expected.checkpoints.map(s=>s.accounting.baseCash),['97812','97059.05','98006.35']);
  validateHistoricalResult(w,ledgerHistory(w.instruments,w.events,w.input,w.options));
});

test('checker rejects balanced-looking accounting corruption and extra holdings',()=>{
  const w=generateHistoricalWorkload({seed:0,shape:'breadth',periods:2,units:2});
  const result=ledgerHistory(w.instruments,w.events,w.input,w.options);
  const changed=structuredClone(result);changed.snapshots[1].portfolios[0].income='999';
  assert.throws(()=>validateHistoricalResult(w,changed),/income/);
  const badReturn=structuredClone(result);badReturn.periods[0].periodReturn='0';assert.throws(()=>validateHistoricalResult(w,badReturn),/period return/);
  const engine=new AccountingEngine(w.instruments,{...w.options,retainJournals:false,retainDisposals:false});engine.replay(w.events);
  validateHistoricalPositions(w,engine.states);const first=[...engine.states.values()][0],position=first.positions.get('u0:E')!;
  position.lots.push({...position.lots[0],id:'unexplained-lot'});assert.throws(()=>validateHistoricalPositions(w,engine.states),/complete remaining lot/);
});

test('event targets are explicit, deterministic and three shapes remain distinct',()=>{
  for(const shape of ['portfolios','breadth','turnover'] as const){const config={seed:419,shape,periods:2,targetEvents:1000};const a=generateHistoricalWorkload(config),b=generateHistoricalWorkload(config);assert.deepEqual(a,b);assert.equal(a.metadata.events,a.events.length);assert.ok(Math.abs(a.events.length-1000)<100);validateHistoricalResult(a,ledgerHistory(a.instruments,a.events,a.input,a.options));}
});

test('invalid fixture inputs and unavailable public history fail before measurement',()=>{
  assert.throws(()=>generateHistoricalWorkload({seed:-1,shape:'turnover'}),/configuration/);
  assert.throws(()=>generateHistoricalWorkload({seed:1,shape:'turnover',units:2}),/units/);
  assert.throws(()=>generateHistoricalWorkload({seed:1,shape:'portfolios',targetEvents:Infinity}),/target/);
  assert.throws(()=>generateHistoricalWorkload({seed:1,shape:'portfolios',marketData:{equity:{prices:[]},fx:[]}}),/prior observation/);
});

for(const method of ['FIFO','LIFO','HIFO','LOFO','SPECIFIC'] as const)test(`32 persistent equity lots: ${method} preserves independent holdings, basis and history`,()=>{
  const w=generateHistoricalWorkload({seed:73,shape:'breadth',method,periods:4,units:2,initialEquityLots:32,corrections:true,marketData});
  assert.equal(w.metadata.initialEquityLots,32);
  assert.equal(w.metadata.initialOpenLots,68);
  assert.equal(w.metadata.maxOpenLots,72);
  assert.equal(w.metadata.finalOpenLots,68);
  validateHistoricalResult(w,ledgerHistory(w.instruments,w.events,w.input,w.options));
  const engine=new AccountingEngine(w.instruments,{...w.options,retainJournals:false,retainDisposals:false});engine.replay(w.events);
  validateHistoricalPositions(w,engine.states);
  for(const id of ['u0:E','u1:E']){const position=engine.states.get('P')!.positions.get(id)!;assert.equal(position.quantity,'160');assert.equal(position.lots.filter(lot=>lot.quantity!=='0').length,32)}
  // These are actual security lot counts, excluding derivative contract records.
  const count=(e:AccountingEngine)=>[...e.states.values()].reduce((n,state)=>n+[...state.positions.values()].reduce((m,position)=>m+position.lots.filter(lot=>lot.quantity!=='0').length,0),0);
  assert.equal(count(engine),w.metadata.finalOpenLots);
  const mid=new AccountingEngine(w.instruments,{...w.options,retainJournals:false,retainDisposals:false});mid.replay(w.events,{asOf:w.input.checkpoints[1].date});assert.equal(count(mid),w.metadata.maxOpenLots);
});

test('dense initial lots remain bounded and explicit default2 preserves historical fixture bytes',async()=>{
  const {createHash}=await import('node:crypto');
  const witnesses=[{config:{seed:0,shape:'portfolios' as const,periods:1},hash:'92c33ddc3f83aef2d74bf9fe154919904c8c0bbed6872c574991e4d3d13d2993'},
    {config:{seed:73,shape:'breadth' as const,periods:4,units:2,method:'HIFO' as const,corrections:true},hash:'b601afe357d369d7f88998f00b0ee3fa5c49a3f3eeb5c2dfd11e11dc16b977a5'}];
  for(const {config,hash}of witnesses){const implicit=generateHistoricalWorkload(config),explicit=generateHistoricalWorkload({...config,initialEquityLots:2});assert.deepEqual(implicit,explicit);const {metadata,...financial}=implicit;assert.equal(createHash('sha256').update(JSON.stringify(financial)).digest('hex'),hash)}
  for(const invalid of [0,1,1.5,33,NaN,Infinity])assert.throws(()=>generateHistoricalWorkload({seed:1,shape:'portfolios',initialEquityLots:invalid}),/lot count/);
});

for(const shape of ['portfolios','breadth'] as const)test(`heterogeneous ${shape} mixes four independently checked sleeve profiles`,()=>{
  const config={seed:919,shape,periods:4,units:8,heterogeneous:true,corrections:true,marketData};
  const w=generateHistoricalWorkload(config);assert.deepEqual(w,generateHistoricalWorkload(config));
  assert.equal(w.metadata.method,'MIXED');assert.equal(w.metadata.initialEquityLots,'MIXED');
  assert.deepEqual(w.metadata.sleeveProfiles!.map(p=>[p.initialEquityLots,p.turnover,p.method,p.units]),[[2,1,'FIFO',2],[8,2,'LIFO',2],[16,4,'HIFO',2],[32,8,'LOFO',2]]);
  assert.equal(new Set(w.metadata.sleeveProfiles!.map(p=>p.kernelSha256)).size,4);
  assert.deepEqual(w.expected.unitProfileIndices,[0,1,2,3,0,1,2,3]);
  assert.equal(w.metadata.initialOpenLots,132);assert.equal(w.metadata.maxOpenLots,148);
  validateHistoricalResult(w,ledgerHistory(w.instruments,w.events,w.input,w.options));
  const engine=new AccountingEngine(w.instruments,{...w.options,retainJournals:false,retainDisposals:false});engine.replay(w.events);validateHistoricalPositions(w,engine.states);
  for(let u=0;u<8;u++){const state=engine.states.get(shape==='portfolios'?`P${u}`:'P')!,position=state.positions.get(shape==='breadth'?`u${u}:E`:'E')!;assert.equal(position.quantity,String(5*[2,8,16,32][u%4]));}
  // Sum each independently generated stand-alone profile to check the aggregation,
  // not just each profile's implementation-produced result.
  const finalCents=w.metadata.sleeveProfiles!.reduce((sum,p)=>{const standalone=generateHistoricalWorkload({...config,heterogeneous:false,units:1,method:p.method,turnover:p.turnover,initialEquityLots:p.initialEquityLots});return sum+Math.round(Number(standalone.expected.checkpoints.at(-1)!.accounting.nav)*100)*p.units},0);
  assert.equal(Number(w.expected.checkpoints.at(-1)!.accounting.nav),finalCents/100);
});

test('heterogeneous targets report actual profile volumes and reject a single-book turnover mix',()=>{
  const w=generateHistoricalWorkload({seed:111,shape:'portfolios',periods:2,targetEvents:10000,heterogeneous:true});
  assert.equal(w.events.length,w.metadata.sleeveProfiles!.reduce((n,p)=>n+p.units*p.eventsPerUnit,0));
  assert.ok(Math.abs(w.events.length-10000)<500);assert.ok(w.metadata.sleeveProfiles!.every(p=>p.units>0));
  assert.throws(()=>generateHistoricalWorkload({seed:1,shape:'turnover',heterogeneous:true}),/Heterogeneous sleeves/);
});
