import assert from 'node:assert/strict';
import test from 'node:test';
import { D } from '../src/core/money.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { AccountingService } from '../src/api/service.js';
import { EventStore } from '../src/api/store.js';
import { IncrementalLedgerHistory } from '../src/reports/incremental-history.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';

test('patched Decimal arithmetic bypasses serialized reports and retained accounting and history state',()=>{
  const instruments:Instrument[]=[{id:'E',name:'Equity',assetClass:'equity',currency:'USD'}];
  const envelope={portfolioId:'P',effectiveDate:'2025-01-02',recordedAt:'2025-01-02T00:00:00Z'};
  const events:AccountingEvent[]=[{...envelope,id:'fund',type:'DEPOSIT',amount:'100'},
    {...envelope,id:'buy',type:'BUY',instrumentId:'E',quantity:'2',price:'10',settlementDate:'2025-01-02'},
    {...envelope,id:'settle',type:'SETTLE',tradeId:'buy'}];
  const input={flowTiming:'end-of-day' as const,checkpoints:[{date:'2025-01-02',prices:{E:'10'}},{date:'2025-01-03',prices:{E:'17'}}]};
  const query={asOf:'2025-01-03',prices:{E:'17'},includeJournals:false};
  const store=new EventStore(':memory:'),service=new AccountingService(store),history=new IncrementalLedgerHistory({checkpointStride:1});
  const native=D.prototype.mul;
  try {
    store.appendInstruments(instruments);service.appendEvents(events);
    const warm=service.ledgerHistoryJson(input);
    assert.equal(JSON.parse(warm).snapshots.at(-1).nav,'114');
    history.project(instruments,events,input);
    assert.equal(JSON.parse(service.reportJson('bundle',query)).accounting[0].costBasis,'20');

    D.prototype.mul=function(value){const result=native.call(this,value);return this.eq(2)&&new D(value).eq(10)?result.add(2):result;};
    const expected=ledgerHistory(instruments,events,input);
    assert.equal(expected.snapshots.at(-1)!.nav,'112');
    assert.deepEqual(history.project(instruments,events,input),expected);assert.equal(history.stats.fallback,true);
    assert.equal(service.ledgerHistoryJson(input),JSON.stringify(expected));assert.equal(service.historyStats().fallback,true);
    for(const prices of [query.prices,{...query.prices,unused:'1'}]){
      const bundle=JSON.parse(service.reportJson('bundle',{...query,prices}));assert.equal(bundle.accounting[0].costBasis,'22');assert.equal(bundle.accounting[0].nav,'112');
    }
    assert.equal(service.cacheStats().hits,0);
    D.prototype.mul=native;
    assert.equal(service.ledgerHistoryJson(input),warm);
    assert.equal(JSON.parse(service.reportJson('bundle',query)).accounting[0].costBasis,'20');
  }finally{D.prototype.mul=native;store.close();}
});
