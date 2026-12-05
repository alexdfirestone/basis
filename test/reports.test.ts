import {test} from 'node:test';
import assert from 'node:assert/strict';
import {timeWeightedReturn,moneyWeightedReturn,brinsonFachler,bondAnalytics,consolidate} from '../src/reports/reports.js';
test('TWR removes end-period external contributions and compounds',()=>assert.equal(timeWeightedReturn([{openingNav:'100',closingNav:'160',externalFlowAtEnd:'50'},{openingNav:'160',closingNav:'176',externalFlowAtEnd:'0'}]),'0.21'));
test('XIRR finds known one-year return',()=>assert.ok(Math.abs(moneyWeightedReturn([{date:'2025-01-01',amount:-100},{date:'2026-01-01',amount:110}])-.1)<1e-8));
test('Brinson components reconcile to active return',()=>{const rows=[{portfolioWeight:.6,benchmarkWeight:.5,portfolioReturn:.1,benchmarkReturn:.08},{portfolioWeight:.4,benchmarkWeight:.5,portfolioReturn:.03,benchmarkReturn:.04}];assert.ok(Math.abs(brinsonFachler(rows).activeReturn-.012)<1e-12)});
test('zero coupon duration and price',()=>{const a=bondAnalytics([{years:2,amount:100}],.05);assert.equal(a.macaulayDuration,2);assert.ok(Math.abs(a.dirtyPrice-100/1.05**2)<1e-10)});
test('missing/undefined return cannot be treated as zero',()=>assert.throws(()=>timeWeightedReturn([{openingNav:'0',closingNav:'1',externalFlowAtEnd:'0'}])));
test('empty consolidation is explicitly zero',()=>assert.equal(consolidate([]).nav,'0'));
