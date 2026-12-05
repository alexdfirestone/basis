import assert from 'node:assert/strict';
import test from 'node:test';
import type { Instrument, InstrumentModule, PortfolioState, Position } from '../src/core/types.js';
import { bondModule } from '../src/instruments/bond.js';
import { equityModule } from '../src/instruments/equity.js';
import { reportBundle } from '../src/reports/bundle.js';
import { holdingsReport } from '../src/reports/holdings.js';
import { accountingReport, consolidate } from '../src/reports/reports.js';
import { openTaxLotReport, reconcileTaxLots } from '../src/reports/tax-lots.js';

function args(replace: boolean) {
  const lot = (id: string, quantity = '1', cost = '1') => ({ id, quantity, cost, acquiredDate:'2025-01-02' });
  const position = (id: string): Position => ({ instrumentId:id, quantity:'2', realizedPnl:'0', income:'0', lots:[lot('a'),lot('b')] });
  const current = position('E'), later = position('B');
  const state: PortfolioState = { portfolioId:'P', cash:'0', receivable:'0', payable:'0', fees:'0', income:'0', realizedPnl:'0',
    contributedCapital:'0', journals:[], pendingTrades:new Map(), positions:new Map([['E',current],['B',later]]) };
  const instruments = new Map<string,Instrument>([
    ['E',{ id:'E', name:'Extension', currency:'USD', assetClass:'equity' }],
    ['B',{ id:'B', name:'Native', currency:'USD', assetClass:'bond', couponRate:'0', dayCount:'ACT/365',
      issueDate:'2024-01-01', maturityDate:'2030-01-01', couponFrequency:2 }],
  ]);
  const custom: InstrumentModule = { ...equityModule, accruedInterest(_instrument,q) {
    // This event occurs during open-lot production after the integrated
    // holdings pass has visited the native bond. Position quantity stays fixed.
    if (q === '1') {
      if (replace) later.lots = [lot('new-0','0.50','3'),lot('new-1','0.50','4'),lot('new-2','1','2')];
      else later.lots[0].cost = '7';
    }
    return q;
  } };
  return [[state],instruments,new Map([['equity',custom],['bond',bondModule]]),{E:'3',B:'7'},'2025-01-03'] as const;
}
for (const replace of [false,true]) {
  test('integrated callback edits to later ' + (replace ? 'lot identities and quantities' : 'emitted lot bases') + ' reach reconciliation', () => {
    const ref = args(replace);
    const accounting = accountingReport(...ref), holdings = holdingsReport(...ref), openTaxLots = openTaxLotReport(...ref);
    const expected = { accounting, holdings, consolidation:[consolidate(accounting)], openTaxLots,
      lotReconciliation:reconcileTaxLots(openTaxLots,accounting), disposalTaxLots:[], incomeTaxLots:[], basisAdjustments:[] };
    const actual = reportBundle(...args(replace));
    assert.deepEqual(actual,expected);
    if (replace) assert.deepEqual(actual.openTaxLots.slice(2).map(r => r.lotId),['new-0','new-1','new-2']);
    else assert.deepEqual(actual.openTaxLots.map(r => r.remainingCleanCostBasis),['1','1','7','1']);
  });
}
