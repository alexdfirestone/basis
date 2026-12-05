import assert from 'node:assert/strict';
import test from 'node:test';
import { EventStore } from '../src/api/store.js';
import { AccountingService } from '../src/api/service.js';
import { AccountingEngine } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';

const listed:Instrument={id:'PUBLIC',name:'Public common',assetClass:'equity',currency:'USD'};
const legal:Instrument={...listed,id:'LEGAL',privateShareTerms:{profile:'USD_REGISTERED_PRIVATE_LEGAL_SHARES_V1',
  issuerId:'ISS',legalClassId:'A',classKind:'COMMON',shareIncrement:'1',valuationSource:'CLOSE',sourceRef:'REGISTER'}};

test('a private share cannot also follow the corporate cash profile or reuse an existing instrument ID',()=>{
  const store=new EventStore(':memory:');
  try {
    store.appendInstruments([listed]);
    const before=store.verifyIntegrity();
    for(const invalid of [{...legal,securityCashPolicy:'SECURITY_CASH_MINOR_V1' as const},{...legal,id:listed.id}]){
      assert.throws(()=>new AccountingEngine([listed,invalid]));
      assert.throws(()=>store.appendInstruments([{...listed,id:'ROLLBACK'},invalid]));
      assert.deepEqual(store.instruments(),[listed]);
      assert.deepEqual(store.verifyIntegrity(),before);
    }
  } finally { store.close(); }
});

test('private and public holdings share a cash ledger while portfolio and instrument detail keep their selected scope',()=>{
  const store=new EventStore(':memory:'), service=new AccountingService(store);
  try{
    store.appendInstruments([listed,legal]);
    const date='2025-01-03', time=date+'T12:00:00Z';
    const ledger:AccountingEvent[]=[];
    for(const [p,amount] of [['P','100'],['Q','200']]){
      ledger.push({id:p+'-deposit',type:'DEPOSIT',portfolioId:p,effectiveDate:date,recordedAt:time,amount});
      for(const [id,q,price] of (p==='P'?[['LEGAL','2','10'],['PUBLIC','3','5']]:[['PUBLIC','4','5']])){
        const tradeId=p+id;
        ledger.push({id:tradeId,type:'BUY',portfolioId:p,instrumentId:id,effectiveDate:date,recordedAt:time,quantity:q,price,fee:'0',settlementDate:date},
          {id:tradeId+'-paid',type:'SETTLE',portfolioId:p,effectiveDate:date,recordedAt:time,tradeId});
      }
    }
    service.appendEvents(ledger);
    store.appendMarketObservations([['LEGAL','12'],['PUBLIC','6']].map(([key,value])=>({id:key+'-mark',key,value,source:'CLOSE',kind:'PRICE',currency:'USD',convention:'PER_UNIT',observedAt:time,recordedAt:time})));
    const selected=store.resolveMarketData({source:'CLOSE',keys:['LEGAL','PUBLIC'],asOf:date,maxAgeDays:0});
    const q={asOf:date,prices:selected.prices,valuationEvidence:{selected,maxAgeDays:0},includeJournals:true};
    for(const [id,cash,nav,cost] of [['P','65','107','35'],['Q','180','204','20']]){
      const b=JSON.parse(service.reportJson('bundle',{...q,portfolioIds:[id]}));
      assert.deepEqual(b.accounting.map((r:Record<string,string>)=>[r.portfolioId,r.cash,r.nav,r.costBasis]),[[id,cash,nav,cost]]);
      assert.deepEqual((b.privateShares??[]).map((r:Record<string,string>)=>r.legalShares),id==='P'?['2']:[]);
    }
    for(const kind of ['holdings','tax-lots'] as const){
      for(const instrumentId of ['PUBLIC','LEGAL']){
        const result=JSON.parse(service.reportJson(kind,{...q,portfolioIds:['P'],instrumentIds:[instrumentId]}));
        assert.deepEqual((result.privateShares??[]).map((r:Record<string,string>)=>r.instrumentId),instrumentId==='LEGAL'?['LEGAL']:[]);
        const rows=kind==='holdings'?result.holdings:result.openLots;
        assert.deepEqual(rows.map((r:Record<string,string>)=>[r.portfolioId,r.instrumentId]),[['P',instrumentId]]);
      }
    }
  }finally{store.close()}
});
