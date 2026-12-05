import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {accountingReport} from '../src/reports/reports.js';
test('zero-rate bond has no cash coupon entitlement or missed-coupon requirement',()=>{
 const engine=new AccountingEngine([{id:'ZERO',name:'Zero coupon',assetClass:'bond',currency:'USD',couponRate:'0',faceValue:'100',couponFrequency:2,issueDate:'2025-01-01',maturityDate:'2030-01-01',dayCount:'ACT/365'}]);
 engine.replay([{id:'fund',portfolioId:'P',type:'DEPOSIT',amount:'1000',effectiveDate:'2025-01-01',recordedAt:'2025-01-01T00:00:00Z'},{id:'buy',portfolioId:'P',instrumentId:'ZERO',type:'BUY',quantity:'2',price:'80',effectiveDate:'2025-07-01',settlementDate:'2025-07-02',recordedAt:'2025-07-01T00:00:00Z'}]);
 const report=accountingReport(engine.states.values(),engine.instruments,engine.modules,{ZERO:'90'},'2026-01-02')[0];
 assert.equal(report.accruedIncome,'0');assert.equal(report.nav,'1020');
 assert.throws(()=>accountingReport(engine.states.values(),engine.instruments,engine.modules,{ZERO:'100'},'2030-01-01'),/redemption/);
});
