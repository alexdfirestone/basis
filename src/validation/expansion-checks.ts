import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {AccountingEngine} from '../core/engine.js';
import {reportBundle} from '../reports/bundle.js';
import {getExpansionFixtures,type ExpansionFixture} from './expansion-fixtures.js';

function units(text:string):bigint{const sign=text.startsWith('-')?-1n:1n;const [whole,fraction='']=text.replace(/^-/,'').split('.');assert.ok(fraction.length<=18,'journal quantum');return sign*BigInt(whole+fraction.padEnd(18,'0'))}
/** Evaluate saved literals against production; expectations never come from this adapter. */
export function evaluateExpansionFixture(fixture:ExpansionFixture) {
  const engine=new AccountingEngine(fixture.instruments,fixture.options);
  engine.replay(fixture.events,{asOf:fixture.asOf});
  const result=reportBundle(engine.states.values(),engine.instruments,engine.modules,fixture.prices,fixture.asOf);
  assert.equal(result.accounting.length,1,fixture.id+': accounting row count');
  const row=result.accounting[0] as unknown as Record<string,string>;
  let checks=1;
  for(const [field,value] of Object.entries(fixture.expected.accounting)){assert.equal(row[field],value,fixture.id+': '+field);checks++}
  const lots=result.openTaxLots.map(l=>({instrumentId:l.instrumentId,lotId:l.lotId,quantity:l.remainingQuantity,cost:l.remainingCleanCostBasis}));
  const sort=(a:{instrumentId:string;lotId:string},b:{instrumentId:string;lotId:string})=>a.instrumentId.localeCompare(b.instrumentId)||a.lotId.localeCompare(b.lotId);
  assert.deepEqual(lots.sort(sort),[...fixture.expected.lots].sort(sort),fixture.id+': complete lot identities');checks++;
  assert.deepEqual(Object.fromEntries(result.holdings.map(h=>[h.instrumentId,h.quantity])),fixture.expected.holdings,fixture.id+': holdings');checks++;
  assert.ok(result.lotReconciliation.every(row=>row.reconciled),fixture.id+': lot reconciliation');checks++;
  if(fixture.expected.disposals!==undefined){assert.equal(result.disposalTaxLots.length,fixture.expected.disposals);checks++}
  const balances=new Map<string,bigint>();
  for(const j of engine.states.get('P')!.journals)balances.set(j.eventId,(balances.get(j.eventId)??0n)+units(j.debit)-units(j.credit));
  for(const [id,balance] of balances){assert.equal(balance,0n,fixture.id+': journal '+id);checks++}
  return {checks,result};
}
export function runExpansionScenarioChecks(fixtures=getExpansionFixtures()) {
  const inputHash=createHash('sha256').update(JSON.stringify(fixtures)).digest('hex');
  let checks=0;const outputs=[];
  for(const fixture of fixtures){const evaluation=evaluateExpansionFixture(fixture);checks+=evaluation.checks;outputs.push(evaluation.result)}
  return {passed:true,evaluated:fixtures.length,checks,inputHash,outputHash:createHash('sha256').update(JSON.stringify(outputs)).digest('hex'),scope:'Independent literal and exact-scale/calendar-translated lifecycle witnesses for declared expansion scopes; exact ledger amounts and complete lot identities; not exhaustive certification.'};
}
