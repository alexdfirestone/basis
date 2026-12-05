import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountingEngine, type EngineOptions } from '../src/core/engine.js';
import { D } from '../src/core/money.js';
import type { AccountingEvent,Instrument } from '../src/core/types.js';
import type { ActionTerms } from '../src/core/action-terms.js';
import { reportBundle } from '../src/reports/bundle.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import { AccountingService } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { eventSchema,instrumentSchema } from '../src/api/schemas.js';

const date=(d:number)=>'2024-01-'+String(d).padStart(2,'0');
const eq=(id:string,currency='USD',assetClass:'equity'|'fund'='equity'):Instrument=>({id,name:id,assetClass,currency,securityCashPolicy:'SECURITY_CASH_MINOR_V1'});
const rights=(parent='P',transferability:'NONTRANSFERABLE'|'TRANSFERABLE_ISSUANCE_ONLY'='NONTRANSFERABLE'):Instrument=>
  ({...eq('R'),rightsTerms:{parentInstrumentId:parent,expiryDate:date(8),rightsPerShare:'3',transferability}});
function ev(id:string,type:AccountingEvent['type'],d:number,extra:Partial<AccountingEvent>={}):AccountingEvent{
  return {id,type,portfolioId:'A',effectiveDate:date(d),recordedAt:date(d)+'T12:00:00Z',...extra};
}
const action=(id:string,d:number,instrumentId:string,a:ActionTerms,extra:Partial<AccountingEvent>={})=>
  ev(id,'SECURITY_ACTION',d,{instrumentId,action:a,...extra});
const cap=(amount='10000')=>ev('capital','DEPOSIT',1,{amount});
function trade(id:string,d:number,i:string,q:string,px:string,extra:Partial<AccountingEvent>={},side:'BUY'|'SELL'='BUY'){
  return [ev(id,side,d,{instrumentId:i,quantity:q,price:px,settlementDate:date(d),...extra}),
    ev(id+'-delivery','SETTLE',d,{tradeId:id,fxRate:extra.fxRate})];
}
const reg=(i:string,q:string,d=4,delivery=5,ex=d)=>action('register',d,i,{kind:'REGISTER',registeredQuantity:q,exDate:date(ex),deliveryDate:date(delivery)});
const ref={declarationId:'register'};
function book(ins:Instrument[],events:AccountingEvent[],options:EngineOptions={},asOf=12,prices:Record<string,string>={}){
  for(const i of ins)instrumentSchema.parse(i);for(const e of events)eventSchema.parse(e);
  const engine=new AccountingEngine(ins,options);engine.replay(events);
  const state=engine.states.get('A')!;
  const bundle=reportBundle(engine.states.values(),engine.instruments,engine.modules,Object.assign(Object.fromEntries(ins.map(i=>[i.id,'20'])),prices),date(asOf));
  assert.equal(bundle.lotReconciliation[0].reconciled,true);
  const journal=new Map<string,InstanceType<typeof D>>();
  for(const j of state.journals)journal.set(j.eventId,(journal.get(j.eventId)??new D(0)).add(j.debit).sub(j.credit));
  for(const [id,balance] of journal)assert.ok(balance.isZero(),id);
  return {engine,state,bundle,row:bundle.accounting[0]};
}
test('IBM supplied rounded allocation, relative FMVs, and linked sale retain their original knownAt histories',()=>{
  const ins=[eq('P'),eq('S')],base=[cap(),...trade('buy',2,'P','50','110'),reg('P','50')];
  const dist=action('spin',5,'P',{kind:'SPINOFF',ratio:'0.2',cilPrice:'26.38',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.042'}},{...ref,targetInstrumentId:'S'});
  const b=book(ins,[...base,dist]);assert.deepEqual(b.bundle.openTaxLots.map(l=>[l.remainingQuantity,l.remainingCleanCostBasis]),[['50','5269'],['10','231']]);
  const corrected=action('spin2',5,'P',{kind:'SPINOFF',ratio:'0.2',cilPrice:'26.38',allocation:{policy:'RELATIVE_FMV',parentPrice:'120.85',childPrice:'26.38'}},
    {...ref,targetInstrumentId:'S',supersedes:'spin',recordedAt:date(9)+'T12:00:00Z'});
  const sale=trade('sale',6,'S','10','26.38',{disposalMethod:'SPECIFIC',lotSelections:[{lotId:JSON.stringify(['spin','buy']),quantity:'10'}]},'SELL');
  const events=[...base,dist,...sale,corrected];
  const c=book(ins,events);assert.equal(c.bundle.disposalTaxLots[0].cost,'230.071515785801500087');
  assert.equal(c.bundle.disposalTaxLots[0].acquisitionId,'buy');
  c.engine.replay(events,{knownAt:date(8)+'T23:00:00Z'});assert.equal(c.engine.states.get('A')!.disposals![0].cost,'231');
});
test('OXY mixed merger realizes cash and gross stock FV, then sells the single fractional allocation',()=>{
  const events=[cap(),...trade('buy',2,'P','10','50',{fee:'2'}),reg('P','10'),action('merge',5,'P',{kind:'MIXED_MERGER',ratio:'0.2934',cilPrice:'46.31',
    cashPerShare:'59',successorPrice:'46.31',book:{policy:'FULL_REALIZATION_WITH_FV_SUCCESSOR'}},{...ref,targetInstrumentId:'S'})];
  const b=book([eq('P'),eq('S')],events);assert.deepEqual([b.row.cash,b.row.costBasis,b.row.realizedPnl,b.row.fees],['10131.25','92.62','225.87','2']);
  assert.deepEqual(b.bundle.disposalTaxLots.map(l=>[l.method,l.proceeds,l.cost,l.realizedPnl,l.acquisitionFees]),
    [['MERGER','725.87354','500','225.87354','2'],['CASH_IN_LIEU','43.25','43.25354','-0.00354','0']]);
  assert.deepEqual(b.bundle.openTaxLots.map(l=>[l.remainingQuantity,l.acquiredDate,l.sourceAcquiredDate,l.acquisitionId]),[['2',date(5),date(2),'buy']]);
});
test('explicit carryover boot and fractional settlement independently recognize gain',()=>{
  const e=[cap(),...trade('buy',2,'P','10','10'),reg('P','10'),action('merge',5,'P',{kind:'MIXED_MERGER',ratio:'0.25',cilPrice:'40',cashPerShare:'3',
    successorPrice:'40',book:{policy:'CARRYOVER_WITH_EXPLICIT_BOOT',recognizedGainPerShare:'2'}},{...ref,targetInstrumentId:'S'})];
  const b=book([eq('P'),eq('S')],e);
  assert.deepEqual([b.row.cash,b.row.realizedPnl,b.row.costBasis,b.bundle.openTaxLots[0].acquiredDate],['9950','22','72',date(2)]);
  assert.deepEqual(b.bundle.disposalTaxLots.map(r=>[r.cost,r.proceeds,r.realizedPnl]),[['100','120','20'],['18','20','2']]);
});
test('cash in lieu conserves each acquisition and fee pool while netting fractional entitlements across the account',()=>{
  const events=[cap(),...trade('a',2,'P','3','10',{fee:'3'}),...trade('b',3,'P','3','30',{fee:'6'}),reg('P','6'),
    action('spin',5,'P',{kind:'SPINOFF',ratio:'0.25',cilPrice:'20',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.4'}},{...ref,targetInstrumentId:'S'})];
  const b=book([eq('P'),eq('S')],events);assert.deepEqual(b.bundle.openTaxLots.filter(r=>r.instrumentId==='S').map(r=>[r.remainingQuantity,r.remainingCleanCostBasis,r.remainingAcquisitionFees]),
    [['0.5','8','0.8'],['0.5','24','1.6']]);
  assert.deepEqual(b.bundle.disposalTaxLots.map(r=>[r.quantity,r.proceeds,r.realizedPnl,r.acquisitionFees]),[['0.25','5','1','0.4'],['0.25','5','-7','0.8']]);
  const s=book([eq('P'),eq('S')],[...events.slice(0,-1),action('split',5,'P',{kind:'SPLIT',ratio:'0.25',cilPrice:'20'},ref)]);
  assert.equal(s.state.positions.get('P')!.quantity,'1');assert.equal(s.row.realizedPnl,'-30');
});
test('foreign spinoff separately preserves historic USD and cross-converted local cost',()=>{
  const ins=[eq('P','EUR'),eq('S','GBP')],events=[ev('fund','DEPOSIT',1,{amount:'200',currency:'EUR',fxRate:'1.1'}),
    ...trade('buy',2,'P','10','10',{fxRate:'1.1'}),reg('P','10'),action('spin',5,'P',{kind:'SPINOFF',ratio:'0.5',cilPrice:'20',targetFxRate:'1.5',
      allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.4'}},{...ref,targetInstrumentId:'S',fxRate:'1.2'})];
  const b=book(ins,events,{},6,{'FX:EUR':'1.2','FX:GBP':'1.5'});assert.deepEqual(b.bundle.openTaxLots.map(r=>[r.currency,r.remainingCleanCostBasis,r.localRemainingCleanCostBasis]),
    [['EUR','66','60'],['GBP','44','32']]);
  const sale=trade('sell',7,'S','5','10',{fxRate:'1.6'},'SELL'),c=book(ins,[...events,...sale],{},8,{'FX:EUR':'1.2','FX:GBP':'1.6'});
  assert.deepEqual(c.bundle.disposalTaxLots.map(r=>[r.cost,r.localCost,r.realizedPnl,r.localRealizedPnl,r.securityFxRealized,r.acquisitionId]),[['44','32','36','18','7.2','buy']]);
});
for(const [method,cost,gain] of [['FIFO','10','15'],['LIFO','30','-5'],['HIFO','30','-5'],['LOFO','10','15'],['SPECIFIC','30','-5'],['POOLED_AVERAGE','20','5']] as const){
  for(const kind of ['PARTIAL_TENDER','FUND_REDEEM'] as const)test(kind+' applies '+method+' to original cohorts and charges fees once',()=>{
    const e=[cap(),...trade('a',2,'P','2','10'),...trade('b',3,'P','2','30'),action('accept',4,'P',{kind,quantity:'1',price:'25',fee:'1'},
      method==='POOLED_AVERAGE'?{}:method==='SPECIFIC'?{disposalMethod:method,lotSelections:[{lotId:'b',quantity:'1'}]}:{disposalMethod:method})];
    const b=book([eq('P','USD',kind==='PARTIAL_TENDER'?'equity':'fund')],e,method==='POOLED_AVERAGE'?{pooledAverageCostBooks:{A:['P']}}:{});
    assert.deepEqual(b.bundle.disposalTaxLots.map(r=>[r.method,r.cost,r.proceeds,r.realizedPnl,r.fees]),[[method,cost,'25',gain,'1']]);
    assert.equal(b.row.cash,'9944');assert.equal(b.row.fees,'1');
  });
}
test('published India Fund exercise and different RiverNorth rounding and confirmed oversubscription',()=>{
  const ins=[eq('P','USD','fund'),rights('P','TRANSFERABLE_ISSUANCE_ONLY')],issue=(rounding:'FLOOR_UNITS'|'UP_TO_EXERCISE_MULTIPLE')=>
    action('issue',5,'P',{kind:'RIGHTS_ISSUE',rightsPerUnit:'1',rounding},{...ref,targetInstrumentId:'R'});
  const india=[cap('20000'),...trade('holder',2,'P','1306','1'),reg('P','1306'),issue('FLOOR_UNITS'),
    action('exercise',8,'R',{kind:'RIGHTS_EXERCISE',shares:'435',price:'17.75'},{targetInstrumentId:'P'}),
    action('expire',8,'R',{kind:'RIGHTS_EXPIRE'})];
  const b=book(ins,india);
  assert.deepEqual([b.state.positions.get('P')!.quantity,b.state.positions.get('R')!.quantity,b.row.cash,b.row.costBasis,b.state.contributedCapital],
    ['1741','0','10972.75','9027.25','20000']);
  const rn=[cap(),...trade('holder',2,'P','4','10'),reg('P','4'),issue('UP_TO_EXERCISE_MULTIPLE'),
    action('exercise',6,'R',{kind:'RIGHTS_EXERCISE',shares:'2',price:'18'},{targetInstrumentId:'P'}),
    action('request',7,'R',{kind:'OVERSUB_REQUEST',requestedShares:'3',deposit:'60'})];
  const stage=book([ins[0],rights()],rn,{},7);assert.deepEqual([stage.state.positions.get('P')!.quantity,stage.row.receivable,stage.row.cash],['6','60','9864']);
  const c=book([ins[0],rights()],[...rn,action('allot',9,'R',{kind:'OVERSUB_CONFIRM',shares:'1',price:'18'},{declarationId:'request',targetInstrumentId:'P'})]);
  assert.deepEqual([c.state.positions.get('P')!.quantity,c.row.cash,c.row.receivable,c.row.costBasis],['7','9906','0','94']);
});
test('withholding is independently recoverable or expensed after full disposal of both former lots',()=>{
  const opening=[cap(),...trade('a',2,'P','2','10'),...trade('b',3,'P','3','10'),reg('P','5'),
    action('div',5,'P',{kind:'INCOME_DECLARE',grossPerShare:'20',payDate:date(8)},ref),...trade('sale',6,'P','5','10',{},'SELL')];
  for(const treatment of ['RECOVERABLE_TAX','EXPENSE'] as const){
    const e=[...opening,action('pay',8,'P',{kind:'INCOME_PAY',grossAmount:'100',withheld:'15',treatment},{declarationId:'div'})];
    const b=book([eq('P')],e);
    assert.deepEqual([b.row.income,b.row.cash,b.row.receivable,b.row.fees,b.row.nav],['100','10085',treatment==='EXPENSE'?'0':'15',treatment==='EXPENSE'?'15':'0',treatment==='EXPENSE'?'10085':'10100']);
    assert.deepEqual(b.bundle.incomeTaxLots.map(r=>[r.lotId,r.grossAmount]),[['a','40'],['b','60']]);
    assert.deepEqual(b.bundle.cashClaims!.filter(r=>r.kind==='GROSS_INCOME').map(r=>[r.localWithheld,r.acquisitionId]),[['6','a'],['9','b']]);
    if(treatment==='RECOVERABLE_TAX'){
      const c=book([eq('P')],[...e,action('recover',9,'P',{kind:'TAX_RECOVERY',amount:'15'},{declarationId:'pay'})]);
      assert.deepEqual([c.row.cash,c.row.receivable,c.row.income],['10100','0','100']);
    }
  }
});
test('fund deposit, refund, issue and redemption reconcile through history, SQLite, knownAt correction and reopening',()=>{
  const dir=mkdtempSync(join(tmpdir(),'fund-book-')),file=join(dir,'test.sqlite');
  const i=eq('F','USD','fund'),d=action('sub',2,'F',{kind:'FUND_DEPOSIT',amount:'305'}),
    issue=action('issue',3,'F',{kind:'FUND_CONFIRM',units:'15',nav:'20'},{declarationId:'sub'}),
    sell=action('sell',4,'F',{kind:'FUND_REDEEM',quantity:'5',price:'22'}),e=[cap('1000'),d,issue,sell];
  const marks={checkpoints:[1,2,3,4].map(v=>({date:date(v),prices:{F:v===4?'22':'20'}})),flowTiming:'end-of-day' as const};
  const h=ledgerHistory([i],e,marks);
  assert.deepEqual(h.snapshots.map(v=>[v.nav,v.contributedCapital]),[['1000','1000'],['1000','1000'],['1000','1000'],['1030','1000']]);
  const b=book([i],e);assert.deepEqual([b.row.cash,b.row.costBasis,b.row.realizedPnl],['810','200','10']);
  const corr=action('issue-2',3,'F',{kind:'FUND_CONFIRM',units:'15',nav:'19'},{declarationId:'sub',supersedes:'issue',recordedAt:date(5)+'T12:00:00Z'});
  let store=new EventStore(file);
  try{
    store.appendInstruments([i]);let service=new AccountingService(store);service.appendEvents(e);
    const input={asOf:date(4),prices:{F:'22'},includeJournals:true};
    const original=service.reportJson('bundle',input);service.appendEvents([corr]);service.appendEvents([corr]);
    assert.equal(JSON.parse(service.reportJson('bundle',{...input,knownAt:date(4)+'T23:00:00Z'})).accounting[0].realizedPnl,'10');
    const latest=service.reportJson('bundle',input);assert.notEqual(original,latest);assert.equal(JSON.parse(latest).accounting[0].realizedPnl,'15');
    assert.equal(JSON.parse(service.ledgerHistoryJson(marks)).snapshots.at(-1).nav,'1045');
    store.close();store=new EventStore(file);service=new AccountingService(store);assert.equal(service.reportJson('bundle',input),latest);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
test('prepaid basic rights exercise selects cohorts before confirmation and returns excess escrow',()=>{
  const ins=[eq('P','USD','fund'),rights()],base=[cap(),...trade('a',2,'P','3','5'),...trade('b',3,'P','3','15'),reg('P','6'),
    action('issue',5,'P',{kind:'RIGHTS_ISSUE',rounding:'FLOOR_UNITS',rightsPerUnit:'1'},{...ref,targetInstrumentId:'R'}),
    action('request',6,'R',{kind:'BASIC_REQUEST',shares:'2',deposit:'40'})];
  const before=book(ins,base,{},7);
  assert.deepEqual([before.row.cash,before.row.receivable,before.state.positions.get('R')!.quantity],['9900','40','6']);
  const confirm=action('confirm',8,'R',{kind:'BASIC_CONFIRM',price:'17.75'},{targetInstrumentId:'P',declarationId:'request'});
  for(const options of [{},{pooledAverageCostBooks:{A:['P','R']}}]){
    const b=book(ins,[...base,confirm],options);
    assert.deepEqual([b.row.cash,b.row.receivable,b.state.positions.get('R')!.quantity,b.state.positions.get('P')!.quantity],['9904.5','0','0','8']);
    assert.deepEqual(b.bundle.openTaxLots.filter(r=>r.actionId==='confirm').map(l=>[l.acquisitionId,l.sourceAcquiredDate,l.originalCleanCostBasis,l.remainingQuantity]),
      [['a',date(2),'17.75','1'],['b',date(3),'17.75','1']]);
    const h=ledgerHistory(ins,[...base,confirm],{flowTiming:'end-of-day',checkpoints:[1,5,6,8].map(d=>({date:date(d),prices:{P:'20',R:'0.5'}}))},options);
    assert.deepEqual(h.snapshots.map(s=>s.contributedCapital),['10000','10000','10000','10000']);
  }
});
test('changed local spot on detached gross and tax claims preserves FX realization and gross income',()=>{
  const ins=[eq('P','EUR')],open=[ev('cap','DEPOSIT',1,{currency:'EUR',amount:'100',fxRate:'1'}),
    ...trade('a',2,'P','1','10',{fxRate:'1'}),reg('P','1'),action('income',5,'P',{kind:'INCOME_DECLARE',grossPerShare:'10',payDate:date(7)},{...ref,fxRate:'1.2'}),
    ...trade('s',6,'P','1','10',{fxRate:'1'},'SELL')];
  const marks={'FX:EUR':'1.3'},b=book(ins,open,{},6,marks);
  assert.deepEqual([b.row.receivable,b.row.income,b.row.unsettledFxUnrealized,b.row.nav],['13','12','1','143']);
  const e=[...open,action('pay',7,'P',{kind:'INCOME_PAY',grossAmount:'10',withheld:'2',treatment:'RECOVERABLE_TAX'},{declarationId:'income',fxRate:'1.4'})];
  const c=book(ins,e,{},7,{'FX:EUR':'1.4'});assert.deepEqual([c.row.receivable,c.row.income,c.row.realizedPnl,c.row.nav],['2.8','12','2','154']);
  const recovery=[...e,action('collect',8,'P',{kind:'TAX_RECOVERY',amount:'2'},{declarationId:'pay',fxRate:'1.1'})];
  const d=book(ins,recovery,{},8,{'FX:EUR':'1.1'});assert.deepEqual([d.row.receivable,d.row.income,d.row.realizedPnl,d.row.nav],['0','12','1.4','121']);
  const history=ledgerHistory(ins,recovery,{flowTiming:'end-of-day',checkpoints:[1,5,6,7,8].map(day=>({date:date(day),prices:{P:'10','FX:EUR':day===8?'1.1':day===7?'1.4':day===6?'1.3':day===5?'1.2':'1'}}))});
  assert.equal(history.snapshots.at(-1)!.nav,'121');
});
test('foreign fund deposit FX book, refund and pooled cash basis reconcile without external flows',()=>{
  const ins=[eq('F','GBP','fund')],e=[ev('cap','DEPOSIT',1,{currency:'GBP',amount:'100',fxRate:'1.2'}),
    action('deposit',2,'F',{kind:'FUND_DEPOSIT',amount:'50'},{fxRate:'1.3'}),
    action('issue',3,'F',{kind:'FUND_CONFIRM',units:'4',nav:'12'},{declarationId:'deposit',fxRate:'1.4'})];
  const b=book(ins,e,{},3,{'FX:GBP':'1.4',F:'12'});
  assert.deepEqual([b.row.cash,b.row.realizedPnl,b.row.costBasis,b.row.nav,b.state.contributedCapital],['72.8','10','67.2','140','120']);
});
test('account rounding in USD and JPY and unannotated USD precision are independent',()=>{
  const ins=[eq('P'),{...eq('U'),securityCashPolicy:undefined},eq('Y','JPY')];
  const e=[cap(),ev('yen','DEPOSIT',1,{currency:'JPY',amount:'1000',fxRate:'0.01'}),
    ...trade('usd',2,'P','1','12.345'),...trade('old',2,'U','1','12.345'),...trade('yen-buy',2,'Y','1','100.5',{fxRate:'0.01'})];
  const b=book(ins,e,{},3,{'FX:JPY':'0.01'});
  assert.deepEqual(b.bundle.openTaxLots.map(l=>l.remainingCleanCostBasis),['12.34','12.345','1']);
});
test('low-balance, pooled cohorts retain both ancestor IDs when pre-existing target position joins a spinoff',()=>{
  const ins=[eq('P'),eq('S')],events=[cap(),...trade('s-old',2,'S','2','100'),...trade('a',2,'P','3','10'),...trade('b',3,'P','3','30'),
    reg('P','6'),action('spin',5,'P',{kind:'SPINOFF',ratio:'0.25',cilPrice:'20',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.4'}},{...ref,targetInstrumentId:'S'})];
  const b=book(ins,events,{pooledAverageCostBooks:{A:['P','S']}});
  assert.deepEqual([b.row.cash,b.row.realizedPnl,b.row.costBasis],['9690','-6','304']);
  const target=b.bundle.openTaxLots.filter(l=>l.instrumentId==='S');
  assert.deepEqual(target.map(r=>[r.acquisitionId??r.lotId,r.remainingQuantity]),[['s-old','2'],['a','0.5'],['b','0.5']]);
  assert.ok(new D(target[0].remainingCleanCostBasis).eq('154.666666666666666667'));
  assert.equal(b.bundle.basisAdjustments.filter(r=>r.eventId==='spin'&&r.instrumentId==='S'&&r.reason==='POOLED_AVERAGE_PURCHASE').length,3);
});
test('issuer cash-netting carries a full fractional-only account and reverse-split correction retains selected successor',()=>{
  const ins=[eq('P')],split=action('split',5,'P',{kind:'SPLIT',ratio:'0.25',cilPrice:'8'},ref);
  const e=[cap(),...trade('tiny',2,'P','3','2'),reg('P','3'),split];
  const b=book(ins,e);assert.deepEqual([b.row.cash,b.row.costBasis,b.row.realizedPnl,b.bundle.openTaxLots.length],['10000','0','0',0]);
  const f=[cap(),...trade('tiny',2,'P','8','2'),reg('P','8'),split,
    ...trade('sale',6,'P','1','10',{disposalMethod:'SPECIFIC',lotSelections:[{lotId:JSON.stringify(['split','tiny']),quantity:'1'}]},'SELL'),
    {...split,id:'split2',supersedes:'split',recordedAt:date(9)+'T12:00:00Z'}];
  assert.equal(book(ins,f).bundle.disposalTaxLots[0].lotId,JSON.stringify(['split2','tiny']));
});
test('record locks, due-bill boundary, invalid wire terms and failed actions preserve all state and identity',()=>{
  const ins=[eq('P'),eq('S'),rights()],opening=[cap(),...trade('buy',2,'P','6','10')],rk=reg('P','6',4,5,7);
  const engine=new AccountingEngine(ins);engine.replay([...opening,rk]);
  function rejects(event:AccountingEvent){
    const before=structuredClone(engine.states);
    assert.throws(()=>engine.apply(event));assert.deepEqual(engine.states,before);
    assert.throws(()=>engine.prepareBatch([event]));assert.deepEqual(engine.states,before);
  }
  rejects(trade('s',4,'P','1','9',{},'SELL')[0]);
  rejects(action('bad',5,'P',{kind:'SPINOFF',ratio:'1',cilPrice:'4',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'1.1'}},{...ref,targetInstrumentId:'S'}));
  rejects(action('bad',5,'P',{kind:'MIXED_MERGER',ratio:'1',cilPrice:'1',successorPrice:'9',cashPerShare:'1',
    book:{policy:'CARRYOVER_WITH_EXPLICIT_BOOT',recognizedGainPerShare:'2'}},{...ref,targetInstrumentId:'S'}));
  rejects(action('bad',5,'P',{kind:'SPLIT',ratio:'1',cilPrice:'1'},{...ref,amount:'1000'}));
  const e=action('ok',5,'P',{kind:'SPLIT',ratio:'1',cilPrice:'1'},ref);engine.apply(e);
  rejects(trade('s',6,'P','1','9',{},'SELL')[0]);
  engine.apply(trade('s',7,'P','1','9',{},'SELL')[0]);rejects(reg('P','5',7,8,7));
  assert.throws(()=>new AccountingEngine([{...ins[0],securityCashPolicy:'invalid'} as unknown as Instrument]));
  assert.equal(eventSchema.safeParse({...e,action:{...e.action,unknownField:'1'}}).success,false);
  const before=structuredClone(engine.states);
  assert.throws(()=>engine.replay([...opening,ev('pending','BUY',4,{quantity:'1',price:'2',instrumentId:'P',settlementDate:date(6)}),rk]));
  assert.deepEqual(engine.states,before);
});
test('remaining rights, over-subscription caps, duplicate confirmations and failed escrow never create spare shares',()=>{
  const ins=[eq('P'),rights()],events=[cap(),...trade('buy',2,'P','4','2'),reg('P','4'),action('issue',5,'P',
    {kind:'RIGHTS_ISSUE',rounding:'UP_TO_EXERCISE_MULTIPLE',rightsPerUnit:'1'},{...ref,targetInstrumentId:'R'})];
  const engine=new AccountingEngine(ins);engine.replay(events);
  const reject=(e:AccountingEvent)=>{const before=structuredClone(engine.states);assert.throws(()=>engine.apply(e));assert.deepEqual(engine.states,before);};
  reject(trade('illegal',6,'R','1','1',{},'SELL')[0]);
  reject(action('request',6,'R',{kind:'OVERSUB_REQUEST',requestedShares:'1',deposit:'12'}));
  reject(action('big',6,'R',{kind:'RIGHTS_EXERCISE',shares:'3',price:'2'},{targetInstrumentId:'P'}));
  reject(action('expire',6,'R',{kind:'RIGHTS_EXPIRE'}));
  engine.apply(action('basicEscrow',6,'R',{kind:'BASIC_REQUEST',shares:'2',deposit:'20'}));
  reject(action('double',6,'R',{kind:'RIGHTS_EXERCISE',shares:'1',price:'1'},{targetInstrumentId:'P'}));
  reject(action('confirm',7,'R',{kind:'BASIC_CONFIRM',price:'20'},{targetInstrumentId:'P',declarationId:'basicEscrow'}));
  engine.apply(action('confirm',7,'R',{kind:'BASIC_CONFIRM',price:'9'},{targetInstrumentId:'P',declarationId:'basicEscrow'}));
  engine.apply(action('request',8,'R',{kind:'OVERSUB_REQUEST',requestedShares:'1',deposit:'20'}));
  reject(action('allot',9,'R',{kind:'OVERSUB_CONFIRM',shares:'2',price:'9'},{targetInstrumentId:'P',declarationId:'request'}));
  engine.apply(action('allot',9,'R',{kind:'OVERSUB_CONFIRM',shares:'0',price:'9'},{targetInstrumentId:'P',declarationId:'request'}));
  assert.equal(engine.states.get('A')!.cash,'9974');
  reject(action('allot2',9,'R',{kind:'OVERSUB_CONFIRM',shares:'1',price:'9'},{targetInstrumentId:'P',declarationId:'request'}));
});
test('64 two-cohort account settlements agree with independent integer entitlements and rational basis',()=>{
  for(let a=1;a<=8;a++)for(let z=1;z<=8;z++){
    const sum=a+z,rem=sum%4,oldCost=a*10+z*30,childCost=oldCost/2;
    const e=[cap(),...trade('a',2,'P',String(a),'10'),...trade('z',3,'P',String(z),'30'),reg('P',String(sum)),
      action('spin',5,'P',{kind:'SPINOFF',ratio:'0.25',cilPrice:'12',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.5'}},{...ref,targetInstrumentId:'S'})];
    const b=book([eq('P'),eq('S')],e);
    assert.equal(b.state.positions.get('S')!.quantity,String(Math.floor(sum/4)));
    assert.equal(b.row.cash,String(10000-oldCost+3*rem));
    const realized=new D(3*rem).sub(new D(childCost*rem).div(sum));
    assert.ok(new D(b.row.realizedPnl).sub(realized).abs().lt('0.000000000000001'),a+'/'+z);
    for(const r of b.bundle.disposalTaxLots){
      const units=r.acquisitionId==='a'?a:z,expectedQty=new D(units*rem).div(4*sum);
      assert.ok(new D(r.quantity).sub(expectedQty).abs().lte('0.000000000000000001'));
    }
  }
});
test('HTTP accepts separately registered parent and right, persists actions, serves holdings and rejects an illegal resale',async()=>{
  const {makeServer}=await import('../src/api/server.js'),store=new EventStore(':memory:'),server=makeServer(store);
  await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  try{
    const addr=server.address();assert.ok(addr&&typeof addr!=='string');
    const post=(path:string,payload:unknown)=>fetch('http://127.0.0.1:'+addr.port+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)});
    assert.equal((await post('/instruments',[eq('P')])).status,201);assert.equal((await post('/instruments',[rights()])).status,201);
    const events=[cap(),...trade('a',2,'P','4','2'),reg('P','4'),action('issue',5,'P',{kind:'RIGHTS_ISSUE',rightsPerUnit:'1',rounding:'UP_TO_EXERCISE_MULTIPLE'},{...ref,targetInstrumentId:'R'})];
    assert.equal((await post('/events',events)).status,201);
    assert.equal((await post('/events',trade('resale',6,'R','1','12',{},'SELL'))).status,400);
    assert.equal(store.events().length,events.length);
    const request={asOf:date(6),prices:{P:'2',R:'0.1'}};
    for(const route of ['accounting','holdings','tax-lots','bundle']){
      const result=await post('/reports/'+route,request);assert.equal(result.status,200);const data=await result.json() as any;
      if(route==='accounting')assert.equal(data.portfolios[0].nav,'10000.6');
      if(route==='tax-lots')assert.equal(data.openLots.find((r:{instrumentId:string})=>r.instrumentId==='R').acquisitionId,'a');
      if(route==='bundle')assert.equal(data.lotReconciliation[0].reconciled,true);
    }
    const h=await post('/reports/ledger-history',{checkpoints:[1,5].map(d=>({date:date(d),prices:request.prices})),flowTiming:'end-of-day'});assert.equal(h.status,200);
  }finally{await new Promise<void>(r=>server.close(()=>r()));store.close();}
});
test('EUR predecessor and USD successor preserve historic carrying value and identify inherited FX inside the actual sale gain',()=>{
  const ins=[eq('E','EUR'),eq('U')],e=[ev('cap','DEPOSIT',1,{currency:'EUR',amount:'200',fxRate:'1.25'}),
    ...trade('old',2,'E','10','10',{fxRate:'1.25'}),reg('E','10'),action('dist',5,'E',{kind:'SPINOFF',ratio:'0.1',cilPrice:'15',
      allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.1'}},{...ref,targetInstrumentId:'U',fxRate:'1.5'})];
  const b=book(ins,e,{},6,{'FX:EUR':'1.5',U:'15'}),u=b.bundle.openTaxLots.find(l=>l.instrumentId==='U')!;
  assert.deepEqual([u.remainingCleanCostBasis,u.localRemainingCleanCostBasis,u.inheritedBasisFx,u.remainingInheritedBasisFx,u.basisSourceCurrency,
    u.predecessorLocalBasis,u.predecessorSpotRate,u.predecessorBasisAtSpot,u.acquisitionFxRate],['12.5','12.5','2.5','2.5','EUR','10','1.5','15','1']);
  const sales=[...e,...trade('sale1',6,'U','0.4','15',{},'SELL'),...trade('sale2',7,'U','0.6','15',{},'SELL')];
  const c=book(ins,sales,{},7,{'FX:EUR':'1.5'});
  assert.deepEqual(c.bundle.disposalTaxLots.map(r=>[r.realizedPnl,r.localRealizedPnl,r.securityFxRealized,r.inheritedBasisFxRealized,r.basisSourceCurrency,r.acquisitionId]),
    [['1','1','0','1','EUR','old'],['1.5','1.5','0','1.5','EUR','old']]);assert.equal(c.row.realizedPnl,'2.5');
  const h=ledgerHistory(ins,sales,{flowTiming:'end-of-day',checkpoints:[1,5,6,7].map(d=>({date:date(d),prices:{'FX:EUR':d===1?'1.25':'1.5',E:'9',U:'15'}}))});
  assert.equal(h.snapshots.at(-1)!.cumulativePnl.realized,'2.5');
});
test('mixed profitable and losing predecessor cohorts use supplied per-lot boot and rebind corrected acquisition IDs',()=>{
  const ins=[eq('P'),eq('S')],e=[cap(),...trade('a',2,'P','1','4'),...trade('b',3,'P','1','20'),reg('P','2')];
  const data={kind:'MIXED_MERGER' as const,ratio:'1',successorPrice:'10',cilPrice:'10',cashPerShare:'5'};
  const merge=action('merge',5,'P',{...data,book:{policy:'CARRYOVER_WITH_EXPLICIT_BOOT',recognizedGainByLot:[{lotId:'a',amount:'5'},{lotId:'b',amount:'0'}]}},{...ref,targetInstrumentId:'S'});
  const b=book(ins,[...e,merge]);assert.deepEqual(b.bundle.openTaxLots.map(r=>r.remainingCleanCostBasis),['4','15']);assert.equal(b.row.realizedPnl,'5');
  const corrected={...e[1],id:'a2',supersedes:'a',recordedAt:date(7)+'T12:00:00Z'};
  assert.deepEqual(book(ins,[...e,merge,corrected]).bundle.openTaxLots.map(l=>l.acquisitionId),['a2','b']);
  for(const gains of [[{lotId:'a',amount:'5'}],[{lotId:'b',amount:'0'},{lotId:'b',amount:'0'}],[{lotId:'b',amount:'1'},{lotId:'a',amount:'0'}]]){
    assert.throws(()=>book(ins,[...e,action('invalid',5,'P',{...data,book:{policy:'CARRYOVER_WITH_EXPLICIT_BOOT',recognizedGainByLot:gains}},{...ref,targetInstrumentId:'S'})]));
  }
});
test('fractional stock settlement rounds per account across portfolios and a fractional-quantum cohort',()=>{
  const ins=[eq('P'),eq('S')],base=[cap(),...trade('one',2,'P','3','4'),reg('P','3'),action('merge',5,'P',{kind:'MIXED_MERGER',ratio:'0.25',
    cilPrice:'10',successorPrice:'10',cashPerShare:'1',book:{policy:'FULL_REALIZATION_WITH_FV_SUCCESSOR'}},{...ref,targetInstrumentId:'S'})];
  const second=base.map(e=>({...e,id:'B'+e.id,portfolioId:'B',...(e.tradeId?{tradeId:'B'+e.tradeId}:{}),...(e.declarationId?{declarationId:'B'+e.declarationId}:{})}));
  const b=book(ins,[...base,...second]);
  for(const state of b.engine.states.values())assert.deepEqual([state.positions.get('P')!.quantity,state.positions.get('S')!.quantity,state.cash],['0','0','9998.5']);
  const tiny=[cap(),...trade('a',2,'P','0.000000000000000001','1'),...trade('b',3,'P','1','10'),reg('P','1.000000000000000001'),
    action('split',5,'P',{kind:'SPLIT',ratio:'1',cilPrice:'1'},ref)];
  const q=book(ins,tiny);assert.equal(q.state.positions.get('P')!.quantity,'1');
  for(const r of q.bundle.disposalTaxLots)assert.ok(!new D(r.quantity).gt(r.originalQuantity));
});
test('invalid cash inputs, register references, target profiles and settlement state fail before changes',()=>{
  const ins=[eq('P'),eq('S'),eq('F','USD','fund'),rights()],base=[cap(),...trade('p',2,'P','6','12'),...trade('s',2,'S','3','12')];
  const bad=(events:AccountingEvent[],last:AccountingEvent,code?:RegExp)=>{
    const engine=new AccountingEngine(ins);engine.replay(events);const before=structuredClone(engine.states);
    if(code)assert.throws(()=>engine.apply(last),code);else assert.throws(()=>engine.apply(last));assert.deepEqual(engine.states,before);
  };
  bad(base,action('x',4,'P',{kind:'FUND_DEPOSIT',amount:'1'}));
  bad(base,action('x',4,'F',{kind:'FUND_DEPOSIT',amount:'1.111'}));
  bad(base,action('x',4,'F',{kind:'FUND_DEPOSIT',amount:'1'},{fxRate:'2'}));
  bad(base,action('x',4,'P',{kind:'FUND_REDEEM',quantity:'1',price:'1'}));
  bad(base,action('x',4,'P',{kind:'TAX_RECOVERY',amount:'1'},{declarationId:'no'}));
  bad(base,action('x',4,'P',{kind:'SPINOFF',ratio:'1',cilPrice:'1',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.5'}},{...ref}));
  bad(base,action('x',4,'P',{kind:'SPLIT',ratio:'1',cilPrice:'1'}));
  bad(base,action('x',4,'P',{kind:'SPLIT',ratio:'1',cilPrice:'1'},{declarationId:'absent'}));
  bad(base,ev('x','EQUITY_SPINOFF',4,{instrumentId:'P',targetInstrumentId:'S',ratio:'1',basisFraction:'0.2'}));
  bad(base,ev('x','BUY',4,{instrumentId:'P',action:{kind:'RIGHTS_EXPIRE'},quantity:'1',price:'1',settlementDate:date(4)}));
  bad(base,action('x',4,'R',{kind:'FUND_DEPOSIT',amount:'10'}));
  bad(base,action('x',4,'P',{kind:'RIGHTS_EXPIRE'}));
  const r=reg('P','6'),regBase=[...base,r],spin=action('x',5,'P',{kind:'SPINOFF',ratio:'1',cilPrice:'1',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.5'}},{...ref,targetInstrumentId:'F'});
  bad(regBase,spin);bad(regBase,action('x',4,'P',{kind:'PARTIAL_TENDER',quantity:'1',price:'1'}));
  bad([...base,ev('unsettled','BUY',3,{instrumentId:'S',quantity:'1',price:'10',settlementDate:date(6)}),r],{...spin,targetInstrumentId:'S'});
  const dep=action('deposit',4,'F',{kind:'FUND_DEPOSIT',amount:'10'},{fxRate:'1'});
  bad([...base,dep],action('x',5,'F',{kind:'FUND_CONFIRM',units:'10',nav:'100'},{declarationId:'deposit'}));
  const decl=action('div',5,'P',{kind:'INCOME_DECLARE',grossPerShare:'1',payDate:date(6)},ref);
  bad(regBase,{...decl,action:{kind:'INCOME_DECLARE',grossPerShare:'0.0001',payDate:date(6)}});
  bad(regBase,{...decl,action:{kind:'INCOME_DECLARE',grossPerShare:'1',payDate:date(4)}});
  const paid=action('pay',6,'P',{kind:'INCOME_PAY',grossAmount:'6',withheld:'0',treatment:'EXPENSE'},{declarationId:'div'});
  bad([...regBase,decl],{...paid,action:{kind:'INCOME_PAY',grossAmount:'7',withheld:'0',treatment:'EXPENSE'}});
  bad([...regBase,decl],{...paid,action:{kind:'INCOME_PAY',grossAmount:'6',withheld:'7',treatment:'EXPENSE'}});
  assert.equal(book(ins,[...regBase,decl,paid]).row.cash,'9898');
  const already=JSON.stringify(['div','p']);bad([...regBase,decl],action(already,6,'F',{kind:'FUND_DEPOSIT',amount:'1'}));
  bad([...base,reg('P','6')],action('x',5,'P',{kind:'RIGHTS_ISSUE',rightsPerUnit:'0.01',rounding:'FLOOR_UNITS'},{...ref,targetInstrumentId:'R'}));
  bad([...base,reg('P','6')],action('x',5,'P',{kind:'RIGHTS_ISSUE',rightsPerUnit:'1',rounding:'FLOOR_UNITS'},{...ref,targetInstrumentId:'S'}));
  const g=new AccountingEngine([{...eq('P'),securityCashPolicy:undefined}]);assert.throws(()=>g.apply(reg('P','1')));
  assert.throws(()=>new AccountingEngine([{...eq('B'),assetClass:'bond',dayCount:'ACT/365',couponRate:'0',couponFrequency:1,issueDate:'2024-01-01',maturityDate:'2025-01-01'}]),/equity or fund/);
  assert.throws(()=>new AccountingEngine([eq('P'),{...rights(),rightsTerms:{...rights().rightsTerms!,rightsPerShare:'0.5'}}]));
  const hot=new AccountingEngine(ins);hot.replay([...base,reg('P','6')]);hot.states.get('A')!.encumbered=new Map([['S','1']]);
  assert.throws(()=>hot.apply({...spin,targetInstrumentId:'S'}),/Pledged/);
});
test('inherited FX across CIL, a second spinoff, and full realization is identified exactly once',()=>{
  const ins=[eq('E','EUR'),eq('U'),eq('V')],e=[ev('cap','DEPOSIT',1,{currency:'EUR',amount:'200',fxRate:'1.25'}),...trade('buy',2,'E','10','10',{fxRate:'1.25'}),
    reg('E','10'),action('spin',5,'E',{kind:'SPINOFF',ratio:'0.15',cilPrice:'10',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.3'}},{...ref,targetInstrumentId:'U',fxRate:'1.5'}),
    {...reg('U','1',6,7),id:'r2'},action('spin2',7,'U',{kind:'SPINOFF',ratio:'1',cilPrice:'10',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.5'}},{declarationId:'r2',targetInstrumentId:'V'}),
    {...reg('U','1',8,9),id:'r3'},action('merger',9,'U',{kind:'MIXED_MERGER',ratio:'1',cashPerShare:'5',successorPrice:'20',cilPrice:'20',book:{policy:'FULL_REALIZATION_WITH_FV_SUCCESSOR'}},{declarationId:'r3',targetInstrumentId:'V'})];
  const b=book(ins,e,{},10,{'FX:EUR':'1.5'});
  assert.deepEqual(b.bundle.disposalTaxLots.map(r=>r.inheritedBasisFxRealized),['2.5','2.5']);assert.equal(b.bundle.openTaxLots.find(l=>l.actionId==='spin2')!.remainingInheritedBasisFx,'2.5');
  const lean=book(ins,e,{retainDisposals:false},10,{'FX:EUR':'1.5'});assert.equal(lean.row.nav,b.row.nav);
});
test('full tender, pooled rights exercise, entitlement rounding residue and confirmation boundaries',()=>{
  const ins=[eq('P','USD','fund'),rights(),eq('Q')],base=[cap(),...trade('a',2,'P','0.000000000000000001','1'),...trade('z',3,'P','5.999999999999999999','1'),
    reg('P','6'),action('issue',5,'P',{kind:'RIGHTS_ISSUE',rightsPerUnit:'0.5',rounding:'FLOOR_UNITS'},{...ref,targetInstrumentId:'R'})];
  const opts={pooledAverageCostBooks:{A:['R']}},e=new AccountingEngine(ins,opts);e.replay(base);
  const ex=action('ex',6,'R',{kind:'RIGHTS_EXERCISE',shares:'1',price:'2'},{targetInstrumentId:'P'});
  assert.throws(()=>e.apply({...ex,action:{kind:'RIGHTS_EXERCISE',shares:'0.5',price:'2'}}));
  assert.throws(()=>e.apply({...ex,effectiveDate:date(9)}));
  assert.throws(()=>e.apply(action('hold',6,'R',{kind:'BASIC_REQUEST',shares:'1',deposit:'1'},{disposalMethod:'LIFO'})));
  e.apply(ex);const request=action('req',7,'R',{kind:'OVERSUB_REQUEST',requestedShares:'2',deposit:'10'});e.apply(request);
  assert.throws(()=>e.apply({...request,id:'again'}));assert.throws(()=>e.apply(action('bad',8,'R',{kind:'OVERSUB_CONFIRM',shares:'2',price:'9'},{targetInstrumentId:'P',declarationId:'req'})));
  const q=[cap(),...trade('buy',2,'Q','2','20'),action('close',3,'Q',{kind:'FULL_TENDER',price:'15'})];
  assert.equal(book(ins,q).row.realizedPnl,'-10');
  const f=[cap(),...trade('buy',2,'P','2','20'),reg('P','2'),action('dist',5,'P',{kind:'INCOME_DECLARE',grossPerShare:'5',payDate:date(7)},ref)];
  assert.equal(book(ins,f).bundle.incomeTaxLots[0].type,'FUND_ORDINARY');
});
test('tax expense, gross income and net proceeds remain visible in accounting, holdings, tax lots and history after all shares close',()=>{
  const ins=[eq('P')],events=[cap(),...trade('lot',2,'P','1','10'),reg('P','1'),action('inc',5,'P',{kind:'INCOME_DECLARE',grossPerShare:'100',payDate:date(7)},ref),
    ...trade('sale',6,'P','1','10',{},'SELL')];
  for(const treatment of ['EXPENSE','RECOVERABLE_TAX'] as const){
    const e=[...events,action('pay',7,'P',{kind:'INCOME_PAY',grossAmount:'100',withheld:'10',treatment},{declarationId:'inc'})],b=book(ins,e);
    assert.equal(b.row.cash,'10090');assert.equal(b.row.income,'100');
    assert.equal(b.row.receivable,treatment==='EXPENSE'?'0':'10');assert.equal(b.row.withholdingExpense??'0',treatment==='EXPENSE'?'10':'0');
    const h=ledgerHistory(ins,e,{flowTiming:'end-of-day',checkpoints:[1,6,7].map(d=>({date:date(d),prices:{P:'10'}}))});
    assert.equal(h.periods.at(-1)!.withholdingExpense??'0',treatment==='EXPENSE'?'10':'0');
    const store=new EventStore(':memory:');try{
      store.appendInstruments(ins);const service=new AccountingService(store);service.appendEvents(e);
      const request={asOf:date(7),prices:{P:'10'},includeJournals:false};
      const out=JSON.parse(service.reportJson('holdings',request));assert.deepEqual(out.holdings,[]);
      assert.deepEqual([out.withholding[0].grossIncome,out.withholding[0].baseNetCash,out.withholding[0].baseWithheld,out.withholding[0].withholdingTreatment],['100','90','10',treatment]);
      const inc=JSON.parse(service.reportJson('tax-lots',request)).income[0];assert.deepEqual([inc.grossAmount,inc.paymentEventId,inc.acquisitionId??inc.lotId,inc.withholdingTreatment],['100','pay','lot',treatment]);
    }finally{store.close();}
  }
});
test('issuer validation rejects incorrect FX, duplicate generated lot IDs, duplicate offers and invalid target currencies',()=>{
  const base=[ev('cap','DEPOSIT',1,{currency:'EUR',amount:'100',fxRate:'1'}),...trade('a',2,'P','3','1',{fxRate:'1'}),reg('P','3')];
  const ins=[eq('P','EUR'),eq('S','EUR')],b=new AccountingEngine(ins);b.replay(base);
  const e=action('x',5,'P',{kind:'SPINOFF',ratio:'1',targetFxRate:'1.3',cilPrice:'1',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'1'}},{...ref,targetInstrumentId:'S',fxRate:'1.2'});
  assert.throws(()=>b.apply(e),/Inconsistent/);
  const targetId=JSON.stringify(['spin','a']),bb=new AccountingEngine([eq('P'),eq('S')]);
  bb.replay([cap(),...trade(targetId,2,'S','1','1'),...trade('a',3,'P','2','1'),reg('P','2')]);
  assert.throws(()=>bb.apply(action('spin',5,'P',{kind:'SPINOFF',ratio:'1',cilPrice:'1',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'1'}},{...ref,targetInstrumentId:'S'})),/collision/);
  const rr=new AccountingEngine([eq('P'),rights()]),issue=action('issue',5,'P',{kind:'RIGHTS_ISSUE',rightsPerUnit:'1',rounding:'FLOOR_UNITS'},{...ref,targetInstrumentId:'R'});
  rr.replay([cap(),...trade('a',2,'P','3','1'),reg('P','3'),issue,{...reg('P','3',6,7),id:'next'}]);
  assert.throws(()=>rr.apply({...issue,id:'newissue',declarationId:'next',effectiveDate:date(7)}));
});
test('a rights instrument before its first entitlement and invalid mutated carrying basis fail closed',()=>{
  const ins=[eq('P'),eq('S'),rights()],engine=new AccountingEngine(ins);
  assert.throws(()=>engine.apply(action('ex',2,'R',{kind:'RIGHTS_EXERCISE',shares:'1',price:'5'},{targetInstrumentId:'P'})),/issued offer/);
  engine.replay([cap(),...trade('a',2,'P','2','10'),reg('P','2')]);
  engine.states.get('A')!.positions.get('P')!.lots[0].cost='-1';
  const before=structuredClone(engine.states);
  assert.throws(()=>engine.apply(action('spin',5,'P',{kind:'SPINOFF',ratio:'1',cilPrice:'1',allocation:{policy:'SUPPLIED_BASIS_FRACTION',fraction:'0.5'}},{...ref,targetInstrumentId:'S'})),/Negative basis/);
  assert.deepEqual(engine.states,before);
});
test('USD distribution receivable shares the annotated cash-claim FX report without an FX:USD mark',()=>{
  const i=eq('F','USD','fund'),events=[cap(),...trade('a',2,'F','4','2'),action('sub',3,'F',{kind:'FUND_DEPOSIT',amount:'10'}),
    ev('decl','FUND_DISTRIBUTION',4,{instrumentId:'F',ordinaryPerShare:'1',capitalGainPerShare:'0',returnOfCapitalPerShare:'0',payDate:date(5)})];
  const r=book([i],events,{},4);assert.equal(r.row.receivable,'14');assert.equal(r.row.pendingCurrencyBalances![0].marketAmount,'4');
});

test('loaned, borrowed and posted equity each block a corporate register without changing the book',()=>{
  for(const exposure of ['loaned','borrowed','pledged']){
    const engine=new AccountingEngine([eq('P'),eq('Q')],{financingAudit:true});
    engine.replay([cap(),...trade('own',2,'P','10','10'),...trade('other',2,'Q','1','10')]);
    const details={instrumentId:exposure==='pledged'?'Q':'P',contractId:'contract',allocationId:'alloc',counterpartyId:'bank',
      quantity:'1',fundingProfile:'PREFUNDED_ONLY' as const,settlementDate:date(3)};
    if(exposure==='loaned')engine.apply(ev('loan','LEND_OPEN',3,{...details,lotId:'own'}));
    else engine.apply(ev('borrow','BORROW_OPEN',3,details));
    if(exposure==='pledged')engine.apply(ev('pledge','SECURITY_COLLATERAL_POST',3,{instrumentId:'Q',collateralInstrumentId:'P',
      contractId:'contract',allocationId:'sec',lotId:'own',quantity:'1',settlementDate:date(3),haircut:'0.1'}));
    const before=structuredClone(engine.states);
    assert.throws(()=>engine.apply(reg('P','10')),/financing exposure/);
    assert.deepEqual(engine.states,before);
  }
});

test('delivered short exposure still blocks corporate registration after borrowed custody falls to zero',()=>{
 const e=new AccountingEngine([eq('P')],{financingAudit:true});
 e.replay([cap(),...trade('own',2,'P','2','10'),
   ev('borrow','BORROW_OPEN',3,{instrumentId:'P',contractId:'borrow',allocationId:'units',counterpartyId:'bank',quantity:'1',fundingProfile:'PREFUNDED_ONLY',settlementDate:date(3)}),
   ev('short','SHORT_OPEN',3,{instrumentId:'P',contractId:'borrow',quantity:'1',price:'10',fee:'0',currency:'USD',fxRate:'1',settlementDate:date(3),
     confirmedInvoiceAmount:'10',confirmedAccruedAmount:'0',openingCashPolicy:'GROSS_RECEIPT_THEN_FEE_V1',borrowAllocations:[{allocationId:'units',quantity:'1'}]})]);
 const allocation=e.states.get('A')!.financing!.custody[0];
 assert.deepEqual([allocation.borrowedCustody,allocation.deliveredShort],['0','1']);
 const before=structuredClone(e.states);
 assert.throws(()=>e.apply(reg('P','2')),/financing exposure/);
 assert.deepEqual(e.states,before);
});
