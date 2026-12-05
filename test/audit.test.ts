import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine } from '../src/core/engine.js';
import { accountingReport } from '../src/reports/reports.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
const bond:Instrument={id:'B',name:'Audit bond',assetClass:'bond',currency:'USD',faceValue:'100',couponRate:'0.06',couponFrequency:2,issueDate:'2025-01-01',maturityDate:'2026-01-01',dayCount:'30/360'};
function event(id:string,type:AccountingEvent['type'],fields:Partial<AccountingEvent>={}):AccountingEvent{return {id,type,portfolioId:'P',effectiveDate:'2025-06-01',recordedAt:'2025-06-01T00:00:00Z',...fields}}
function holding(){const e=new AccountingEngine([bond]);e.replay([event('fund','DEPOSIT',{amount:'1000'}),event('buy','BUY',{instrumentId:'B',quantity:'2',price:'100',settlementDate:'2025-06-02'}),event('settle','SETTLE',{tradeId:'buy',effectiveDate:'2025-06-02'})]);return e}
const report=(e:AccountingEngine,date:string)=>accountingReport(e.states.values(),e.instruments,e.modules,{B:'100'},date);
test('a missing coupon cannot silently disappear from NAV at accrual reset',()=>{
 const e=holding();assert.throws(()=>report(e,'2025-07-01'),/Missing coupon/);
 e.apply(event('coupon','COUPON',{instrumentId:'B',amount:'6',effectiveDate:'2025-07-01'}));assert.doesNotThrow(()=>report(e,'2025-07-01'));
});
test('an unredeemed matured bond cannot be reported as a live quoted security',()=>assert.throws(()=>report(holding(),'2026-01-01'),/redemption accounting/));
test('different event IDs cannot cause duplicate coupon cash for the same entitlement',()=>{
 const e=holding();e.apply(event('coupon','COUPON',{instrumentId:'B',amount:'6',effectiveDate:'2025-07-01'}));const cash=e.states.get('P')!.cash;
 assert.throws(()=>e.apply(event('coupon-again','COUPON',{instrumentId:'B',amount:'6',effectiveDate:'2025-07-01'})));assert.equal(e.states.get('P')!.cash,cash);
});
test('selling through an unrecorded coupon cannot erase the missing entitlement',()=>{
 const e=holding();assert.throws(()=>e.apply(event('sell','SELL',{instrumentId:'B',quantity:'2',price:'100',effectiveDate:'2025-07-02',settlementDate:'2025-07-03'})));
});
test('coupon-crossing settlement and payment-day trades fail closed until entitlement support exists',()=>{
 for(const effectiveDate of ['2025-06-30','2025-07-01']){const e=holding();assert.throws(()=>e.apply(event('boundary','BUY',{instrumentId:'B',quantity:'1',price:'100',effectiveDate,settlementDate:'2025-07-02'})));}
});
test('same-day correction preserves the original trade position in FIFO economic order',()=>{
 const eq:Instrument={id:'E',name:'Equity',assetClass:'equity',currency:'USD'};
 const e=new AccountingEngine([eq]);
 e.replay([event('fund','DEPOSIT',{amount:'1000'}),event('buy','BUY',{instrumentId:'E',quantity:'2',price:'100',settlementDate:'2025-06-02'}),event('sell','SELL',{instrumentId:'E',quantity:'1',price:'110',settlementDate:'2025-06-02'}),event('corrected-buy','BUY',{instrumentId:'E',quantity:'2',price:'90',settlementDate:'2025-06-02',recordedAt:'2025-06-03T00:00:00Z',supersedes:'buy'})]);
 assert.equal(e.states.get('P')!.realizedPnl,'20');assert.equal(e.states.get('P')!.positions.get('E')!.quantity,'1');
});
