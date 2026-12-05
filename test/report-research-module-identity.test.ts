import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import type { Instrument, InstrumentModule, PortfolioState } from '../src/core/types.js';
import { bondModule, equityModule } from '../src/instruments/index.js';
import { openTaxLotReport } from '../src/reports/tax-lots.js';

function fixture(assetClass: 'bond' | 'equity') {
  const instrument: Instrument = { id: 'X', name: 'Callback compatibility witness', assetClass, currency: 'USD',
    ...(assetClass === 'bond' ? { faceValue: '100', couponRate: '0.06', couponFrequency: 2,
      issueDate: '2024-01-01', maturityDate: '2030-01-01', dayCount: '30/360' as const } : {}) };
  const quantities = ['1', '2', '1', '4'];
  const state: PortfolioState = { portfolioId: 'P', cash: '10000', receivable: '0', payable: '0', contributedCapital: '10000',
    fees: '0', income: '0', realizedPnl: '0', journals: [], pendingTrades: new Map(), positions: new Map([['X', {
      instrumentId: 'X', quantity: '8', realizedPnl: '0', income: '0',
      lots: quantities.map((quantity, i) => ({ id: 'l' + i, quantity, cost: '100', acquiredDate: '2024-07-02', accruedCost: '0' })),
    }]]) };
  return { instrument, state };
}

test('report search module identity: replacing an exported method preserves legacy custom callback order', () => {
  // This deliberately stateful callback tests extension compatibility, not a
  // supported financial instrument formula. Its returned final residual stays
  // nonnegative, allowing the callback ordering difference to be observed.
  for (const assetClass of ['bond', 'equity'] as const) {
    const module: InstrumentModule = assetClass === 'bond' ? bondModule : equityModule;
    const saved = module.accruedInterest, { instrument, state } = fixture(assetClass);
    let calls = 0;
    try {
      module.accruedInterest = (_instrument, quantity) => { calls++; return quantity === '8' ? '100' : String(calls); };
      const rows = openTaxLotReport([state], new Map([['X', instrument]]), new Map([[assetClass, module]]), { X: '100' }, '2024-07-03');
      assert.deepEqual(rows.map(row => row.accruedMarketValue), ['2', '3', '4', '91'], assetClass);
      assert.equal(calls, 4, assetClass + ': a mutable exported method is not proof of native identity');
    } finally {
      module.accruedInterest = saved;
    }
  }
});

test('report search module identity: native identity does not depend on when report code is imported', () => {
  for (const assetClass of ['bond', 'equity'] as const) {
    const instrumentUrl = new URL('../src/instruments/' + assetClass + '.js', import.meta.url).href;
    const reportUrl = new URL('../src/reports/tax-lots.js', import.meta.url).href;
    // A fresh child makes the import ordering real: the exported method is
    // changed before any report module or report-local helper is initialized.
    const source = `
      import assert from 'node:assert/strict';
      const module = (await import(${JSON.stringify(instrumentUrl)}))[${JSON.stringify(assetClass + 'Module')}];
      const saved = module.accruedInterest;
      let calls = 0;
      try {
        module.accruedInterest = (_instrument, quantity) => { calls++; return quantity === '8' ? '100' : String(calls); };
        const { openTaxLotReport } = await import(${JSON.stringify(reportUrl)});
        const instrument = { id: 'X', name: 'Callback witness', assetClass: ${JSON.stringify(assetClass)}, currency: 'USD',
          faceValue: '100', couponRate: '0.06', couponFrequency: 2, issueDate: '2024-01-01', maturityDate: '2030-01-01', dayCount: '30/360' };
        const state = { portfolioId: 'P', cash: '10000', receivable: '0', payable: '0', contributedCapital: '10000',
          fees: '0', income: '0', realizedPnl: '0', journals: [], pendingTrades: new Map(), positions: new Map([['X', {
            instrumentId: 'X', quantity: '8', realizedPnl: '0', income: '0', lots: ['1','2','1','4'].map((quantity, i) =>
              ({ id: 'l' + i, quantity, cost: '100', acquiredDate: '2024-07-02', accruedCost: '0' })) }]]) };
        const rows = openTaxLotReport([state], new Map([['X', instrument]]), new Map([[${JSON.stringify(assetClass)}, module]]), { X: '100' }, '2024-07-03');
        assert.deepEqual(rows.map(row => row.accruedMarketValue), ['2','3','4','91']);
        assert.equal(calls, 4);
      } finally { module.accruedInterest = saved; }
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, assetClass + ': ' + result.stderr);
  }
});

test('a custom module can update native coupon terms between portfolios in a report call', () => {
  const {instrument: bond} = fixture('bond'), {instrument: equity} = fixture('equity');
  bond.id='B'; bond.faceValue='100'; bond.couponRate='0.12'; equity.id='E';
  const custom: InstrumentModule = {...equityModule, accruedInterest(_instrument, quantity) {
    if (quantity === '1') bond.couponRate = '0.06';
    return quantity;
  }};
  function book(portfolioId: string, instrument: Instrument, quantities: string[], total: string) {
    if(instrument.assetClass!=='equity'&&instrument.assetClass!=='bond')throw new Error('Legacy fixture requires equity or bond');
    const {state} = fixture(instrument.assetClass);
    state.portfolioId = portfolioId;
    const position = state.positions.get('X')!;
    position.instrumentId = instrument.id;
    position.quantity = total;
    position.lots = quantities.map((quantity,id)=>({id: portfolioId+id, quantity, cost:'100',acquiredDate:'2024-07-02'}));
    state.positions = new Map([[instrument.id,position]]);
    return state;
  }
  const states = [book('P',bond,['1','3'],'4'),book('Q',equity,['1','7'],'8'),book('R',bond,['1','3'],'4')];
  const rows = openTaxLotReport(states, new Map([['B',bond],['E',equity]]),
    new Map([['bond',bondModule],['equity',custom]]),{B:'100',E:'1'},'2024-07-31');
  assert.deepEqual(rows.map(row=>row.accruedMarketValue), ['1','3','1','7','0.5','3.5']);
});
