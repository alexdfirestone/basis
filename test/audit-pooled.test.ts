import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import { D } from '../src/core/money.js';
import type { AccountingEvent, Instrument, PortfolioState } from '../src/core/types.js';

const bond:Instrument={id:'B',name:'Pooled bond audit',assetClass:'bond',currency:'USD',faceValue:'1000',couponRate:'0.06',couponFrequency:2,issueDate:'2024-01-01',maturityDate:'2030-01-01',dayCount:'30/360'};
function event(id:string,type:AccountingEvent['type'],date:string,fields:Partial<AccountingEvent>={}):AccountingEvent{return {id,type,portfolioId:'P',instrumentId:'B',effectiveDate:date,recordedAt:`${date}T12:00:00Z`,...fields}}
function assertLotJournalBalances(state:PortfolioState, lotIds:string[]){
 const byEvent=new Map<string,InstanceType<typeof D>>();
 for(const row of state.journals)byEvent.set(row.eventId,(byEvent.get(row.eventId)??new D(0)).add(row.debit).sub(row.credit));
 for(const [eventId,balance] of byEvent)assert.equal(balance.toFixed(),'0',`Event ${eventId} must balance`);
 for(const lotId of lotIds){
  const lot=state.positions.get('B')!.lots.find(row=>row.id===lotId);
  for(const [account,expected] of [['investments',lot?.cost??'0'],['purchased_accrued_interest',lot?.accruedCost??'0']]){
   const actual=state.journals.filter(row=>row.account===account&&row.lotId===lotId).reduce((sum,row)=>sum.add(row.debit).sub(row.credit),new D(0));assert.equal(actual.toFixed(),expected,`${account} journal must reconstruct ${lotId}`);
  }
 }
 const byAdjustmentEvent=new Map<string,InstanceType<typeof D>>();
 for(const row of state.basisAdjustments??[])byAdjustmentEvent.set(row.eventId,(byAdjustmentEvent.get(row.eventId)??new D(0)).add(row.adjustment));
 for(const adjustment of byAdjustmentEvent.values())assert.equal(adjustment.toFixed(),'0','Pool basis transfers cannot change aggregate cost');
}

test('pooled bond clean cost changes while purchased accrued and fee lineage remain with acquisition lots',()=>{
 const e=new AccountingEngine([bond],{pooledAverageCostBooks:{P:['B']}});
 e.apply(event('first','BUY','2025-01-30',{quantity:'2',price:'98',fee:'0.3',settlementDate:'2025-02-01'}));
 e.apply(event('second','BUY','2025-02-28',{quantity:'1',price:'102',fee:'0.2',settlementDate:'2025-03-01'}));
 let state=e.states.get('P')!;
 assertLotJournalBalances(state,['first','second']);
 const lots=state.positions.get('B')!.lots;
 assert.deepEqual(lots.map(lot=>[lot.id,lot.originalCost,lot.accruedCost]),[['first','1960','10'],['second','1020','10']]);
 e.apply(event('partial','SELL','2025-03-31',{quantity:'2.5',price:'104',fee:'0.1',settlementDate:'2025-04-01'}));
 state=e.states.get('P')!;assertLotJournalBalances(state,['first','second']);
 const disposed=state.disposals!.filter(row=>row.saleEventId==='partial');
 const sum=(field:'cost'|'proceeds'|'accruedCost'|'accruedProceeds'|'acquisitionFees'|'earnedInterest')=>disposed.reduce((total,row)=>total.add(row[field]),new D(0)).toFixed();
 // Hand-derived: clean pool cost 2*980+1*1020=2980; sold fraction 2.5/3=5/6.
 assert.equal(sum('cost'),'2483.333333333333333333');assert.equal(sum('proceeds'),'2600');
 assert.equal(sum('accruedCost'),'15');assert.equal(sum('accruedProceeds'),'37.5');assert.equal(sum('earnedInterest'),'22.5');assert.equal(sum('acquisitionFees'),'0.4');
 assert.equal(state.realizedPnl,'116.666666666666666667');assert.equal(state.purchasedAccrued,'5');
 assert.equal(state.positions.get('B')!.lots[0].cost,'496.666666666666666667');
 e.apply(event('finish','SELL','2025-04-02',{quantity:'0.5',price:'104',settlementDate:'2025-04-03'}));
 state=e.states.get('P')!;assertLotJournalBalances(state,['first','second']);
 assert.equal(state.positions.get('B')!.quantity,'0');assert.equal(state.positions.get('B')!.lots.length,0);
 assert.equal(state.disposals!.reduce((sum,row)=>sum.add(row.cost),new D(0)).toFixed(),'2980');
 assert.equal(state.purchasedAccrued,'0');assert.equal(state.realizedPnl,'140');
});

test('half-even pool residual transfers leave closed lot investment journals at zero',()=>{
 const eq:Instrument={id:'B',name:'Residual audit',assetClass:'equity',currency:'USD'};
 const e=new AccountingEngine([eq],{pooledAverageCostBooks:{P:['B']}});
 e.apply(event('first','BUY','2025-01-02',{quantity:'0.2',price:'0',settlementDate:'2025-01-03'}));
 e.apply(event('second','BUY','2025-01-02',{quantity:'0.1',price:'0.00000000000000001',settlementDate:'2025-01-03'}));
 for(let i=0;i<3;i++){
  e.apply(event(`sale-${i}`,'SELL','2025-01-02',{quantity:'0.1',price:'1',settlementDate:'2025-01-03'}));
  assertLotJournalBalances(e.states.get('P')!,['first','second']);
 }
 assert.equal(e.states.get('P')!.disposals!.reduce((sum,row)=>sum.add(row.cost),new D(0)).toFixed(),'0.000000000000000001');
});
