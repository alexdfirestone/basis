import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {AccountingEngine} from '../core/engine.js';
import {EventStore} from '../api/store.js';
import {AccountingService} from '../api/service.js';
import {ledgerHistory} from '../reports/ledger-history.js';
import {reportBundle} from '../reports/bundle.js';
import {checkGlobalHistory,checkGlobalLots,generateGlobalWorkload,globalCorrection,globalWorkloadHash} from './global-workload.js';

/** Untimed development/admission smoke. Uses smoke seeds only; never consumes
 * held-out plans. A failed check leaves its SQLite reproduction in tmpdir. */
export function checkGlobalWorkloads() {
  const records=[];
  for(const config of [
    {seed:120211,portfolios:2,instrumentsPerPortfolio:3,lotsPerInstrument:2,periods:3},
    {seed:120223,portfolios:1,instrumentsPerPortfolio:6,lotsPerInstrument:3,periods:4},
    {seed:120227,portfolios:1,instrumentsPerPortfolio:3,lotsPerInstrument:12,periods:3},
  ]) {
    const workload=generateGlobalWorkload(config),hash=globalWorkloadHash(workload),history=ledgerHistory(workload.instruments,workload.events,workload.input),historyChecks=checkGlobalHistory(workload,history);
    const engine=new AccountingEngine(workload.instruments);engine.replay(workload.events);
    const last=workload.input.checkpoints.at(-1)!,bundle=reportBundle(engine.states.values(),engine.instruments,engine.modules,last.prices,last.date),lotChecks=checkGlobalLots(workload,bundle.openTaxLots);
    const correction=globalCorrection(workload),canonicalCorrected=ledgerHistory(workload.instruments,correction.expected.events,workload.input);checkGlobalHistory(correction.expected,canonicalCorrected);
    const path=join(mkdtempSync(join(tmpdir(),'global-correctness-')),'book.sqlite');let store=new EventStore(path),service=new AccountingService(store);
    try {
      store.appendInstruments(workload.instruments);service.appendEvents(workload.events);
      assert.equal(service.ledgerHistoryJson(workload.input),JSON.stringify(history));
      const before=service.cacheStats();assert.equal(service.ledgerHistoryJson(workload.input),JSON.stringify(history));assert.equal(service.cacheStats().hits,before.hits+1);
      service.appendEvents([correction.event]);const corrected=service.ledgerHistoryJson(workload.input);checkGlobalHistory(correction.expected,JSON.parse(corrected));assert.equal(corrected,JSON.stringify(canonicalCorrected));
      const knownInput={...workload.input,knownAt:workload.events.at(-1)!.recordedAt};assert.deepEqual(JSON.parse(service.ledgerHistoryJson(knownInput)),ledgerHistory(workload.instruments,correction.expected.events,knownInput));
      const scoped={...workload.input,portfolioIds:['P0']};assert.deepEqual(JSON.parse(service.ledgerHistoryJson(scoped)),ledgerHistory(workload.instruments,correction.expected.events,scoped));
      const altered=structuredClone(workload.input);altered.checkpoints.at(-1)!.prices['FX:EUR']='1.5';assert.deepEqual(JSON.parse(service.ledgerHistoryJson(altered)),ledgerHistory(workload.instruments,correction.expected.events,altered));assert.equal(service.ledgerHistoryJson(workload.input),corrected);
      const beforeFailure=store.events().length;assert.throws(()=>service.appendEvents([{...correction.event,id:correction.event.id+'-invalid',supersedes:correction.event.id,amount:'-1'}]));assert.equal(store.events().length,beforeFailure);assert.equal(service.ledgerHistoryJson(workload.input),corrected);
      store.close();store=new EventStore(path);service=new AccountingService(store);assert.equal(service.ledgerHistoryJson(workload.input),corrected);store.verifyIntegrity();assert.equal(globalWorkloadHash(workload),hash);
      records.push({status:'passed' as const,seed:config.seed,events:workload.events.length,historyAssertions:historyChecks.assertions,lotAssertions:lotChecks.assertions,sourceUnchanged:true,completeReplayParity:true,cacheCorrectionScopePriceKnownAtRestart:true,failedWriteAtomic:true});
    }finally{store.close()}
  }
  return{status:'passed' as const,scope:'Three development smoke seeds; no held-out evaluation, no timings, no performance inference.',records};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){const result=checkGlobalWorkloads();if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result))}
