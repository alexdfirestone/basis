import assert from 'node:assert/strict';
import test from 'node:test';
import type { Instrument, PortfolioState } from '../src/core/types.js';
import { bondModule, equityModule } from '../src/instruments/index.js';
import { accountingReport } from '../src/reports/reports.js';
import { holdingsReport } from '../src/reports/holdings.js';
import { openTaxLotReport } from '../src/reports/tax-lots.js';

const endings = ['\n', '\r', '\u2028', '\u2029', '\r\n'];
const terms = (): Instrument => ({ id: 'B', assetClass: 'bond', currency: 'USD', name: 'Grammar fixture',
  faceValue: '100', couponRate: '0.06', couponFrequency: 2, issueDate: '2024-01-01', maturityDate: '2030-01-01', dayCount: '30/360' });

test('report search grammar: optimized bond arithmetic rejects trailing line terminators in every numeric operand', () => {
  for (const ending of endings) {
    assert.throws(() => bondModule.accruedInterest(terms(), '1' + ending, '2024-07-03'), Error, 'quantity ' + JSON.stringify(ending));
    assert.throws(() => bondModule.accruedInterest({ ...terms(), faceValue: '100' + ending }, '1', '2024-07-03'), Error, 'face ' + JSON.stringify(ending));
    assert.throws(() => bondModule.accruedInterest({ ...terms(), couponRate: '0.06' + ending }, '1', '2024-07-03'), Error, 'rate ' + JSON.stringify(ending));
  }
});

test('report search grammar: report fast paths do not admit malformed public lot costs or quotes', () => {
  const instrument: Instrument = { id: 'E', assetClass: 'equity', currency: 'USD', name: 'Grammar equity' };
  const instruments = new Map([['E', instrument]]), modules = new Map([['equity', equityModule]]);
  const state: PortfolioState = { portfolioId: 'P', cash: '100', receivable: '0', payable: '0', contributedCapital: '100',
    fees: '0', realizedPnl: '0', income: '0', journals: [], pendingTrades: new Map(),
    positions: new Map([['E', { instrumentId: 'E', quantity: '2', realizedPnl: '0', income: '0', lots: [
      { id: 'a', quantity: '1', cost: '1', acquiredDate: '2024-07-02' },
      { id: 'b', quantity: '1', cost: '2', acquiredDate: '2024-07-02' },
    ] }]]) };
  const prices = { E: '3' };
  for (const ending of endings) for (const report of [accountingReport, holdingsReport, openTaxLotReport]) {
    state.positions.get('E')!.lots[1].cost = '2'; prices.E = '3';
    report([state], instruments, modules, prices, '2024-07-03');
    state.positions.get('E')!.lots[1].cost = '2' + ending;
    assert.throws(() => report([state], instruments, modules, prices, '2024-07-03'), Error, report.name + ': cost ' + JSON.stringify(ending));
    state.positions.get('E')!.lots[1].cost = '2'; prices.E = '3' + ending;
    assert.throws(() => report([state], instruments, modules, prices, '2024-07-03'), Error, report.name + ': quote ' + JSON.stringify(ending));
  }
});
