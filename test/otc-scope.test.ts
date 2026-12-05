import test from 'node:test';
import assert from 'node:assert/strict';
import { EventStore } from '../src/api/store.js';
import { AccountingService } from '../src/api/service.js';
import type { Instrument } from '../src/core/types.js';
test('instrument-filtered holdings and tax registers retain whole-portfolio NAV and reconciliation',()=>{
  const store=new EventStore(':memory:');
  const i:Instrument={id:'N',name:'NDF',assetClass:'fx-forward',currency:'USD',issueDate:'2026-01-02',maturityDate:'2026-01-10',otcTerms:{profile:'USD_SETTLED_NDF_V1',referenceCurrency:'JPY',
    settlementCurrency:'USD',referenceNotional:'100',strikeRate:'1',quoteOrientation:'USD_PER_REFERENCE',fixingDate:'2026-01-09',paymentDate:'2026-01-10'}};
  const s=new AccountingService(store);const e={effectiveDate:'2026-01-02',recordedAt:'2026-01-02T12:00:00Z',portfolioId:'P'};
  try{
    store.appendInstruments([i,{id:'S',name:'Stock',assetClass:'equity',currency:'USD'}]);
    s.appendEvents([{...e,id:'fund',type:'DEPOSIT',amount:'1000'},{...e,id:'b',type:'BUY',instrumentId:'S',quantity:'10',price:'20',settlementDate:e.effectiveDate},
      {...e,id:'s',type:'SETTLE',tradeId:'b'}, {...e,type:'OTC_OPEN',id:'o',side:'LONG',quantity:'1',instrumentId:'N'}]);
    const input={asOf:e.effectiveDate,prices:{S:'22',N:'5'},includeJournals:false};
    const fetch=(a:'holdings'|'tax-lots',ids:string[])=>JSON.parse(s.reportJson(a,{...input,instrumentIds:ids}));
    const h=fetch('holdings',['N']);assert.deepEqual([h.holdings.length,h.holdings[0].portfolioNav,h.otcLots.length],[1,'1025',1]);
    const t=fetch('tax-lots',['S']);assert.deepEqual([t.openLots.length,t.otcLots.length,t.contractPositions.length,t.reconciliation[0].reconciled],[1,0,0,true]);
    assert.deepEqual(fetch('holdings',[]).holdings,[]);assert.throws(()=>fetch('tax-lots',['missing']),/registered/);
    assert.throws(()=>s.reportJson('accounting',{...input,instrumentIds:['N']}),/scope/);
  }finally{store.close();}
});
