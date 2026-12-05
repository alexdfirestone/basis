import assert from 'node:assert/strict';
import test from 'node:test';
import { EventStore } from '../src/api/store.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { Instrument } from '../src/core/types.js';

test('LP and public registrations cannot share terms or a global instrument ID', () => {
  const equity: Instrument = {id:'PUBLIC', name:'Public common', assetClass:'equity', currency:'USD'};
  const lp: Instrument = {id:'LP',name:'Registered LP',assetClass:'private-fund',currency:'USD',privateFundTerms:{
    profile:'REGISTERED_LP_INTEREST_USD_NOTICE_COMPONENTS_V1',recognition:'CONFIRMED_CAPITAL_CREDIT_AT_NOTICE_V1',valuation:'SUPPLIED_POST_NOTICE_LP_NAV_V1'
  }};
  const store = new EventStore(':memory:');
  try {
    store.appendInstruments([equity]);
    const before = store.verifyIntegrity();
    for (const invalid of [{...lp,securityCashPolicy:'SECURITY_CASH_MINOR_V1' as const},{...lp,id:equity.id}]) {
      assert.throws(() => new AccountingEngine([equity,invalid]));
      assert.throws(() => store.appendInstruments([{...equity,id:'ROLLBACK'},invalid]));
      assert.deepEqual(store.instruments(),[equity]);
      assert.deepEqual(store.verifyIntegrity(),before);
    }
  } finally { store.close(); }
});
