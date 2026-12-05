import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { add, bondReference, decimal, equityReference, externalReferences, fundReference, generatedReferences, issuerBondReference, mixedReference, rat, referenceMethods, text } from '../src/validation/reference-books.js';
import { compareReference } from '../src/validation/reference-compare.js';
import { evaluateReferenceInput, referenceHash } from '../src/validation/reference-adapter.js';
import { parseReferenceArguments, runReferenceValidation } from '../src/validation/reference-loop.js';
import type { ReferenceCase, ReferenceOutcome } from '../src/validation/reference-contract.js';

const moduleRoot=fileURLToPath(new URL('../src',import.meta.url));
const expectedOutcome=(c:ReferenceCase):ReferenceOutcome=>({checkpoints:c.checkpoints.map(cp=>({date:cp.date,accounting:structuredClone(cp.expected.accounting),holdings:structuredClone(cp.expected.holdings??[]),lots:structuredClone(cp.expected.lots??[]),income:structuredClone(cp.expected.income??[]),disposals:structuredClone(cp.expected.disposals??[])})),timeWeightedReturn:c.expectedTwr});

test('reference exact rational arithmetic rounds signed ties half-even without production decimal arithmetic',()=>{
  assert.equal(text(rat(1,8),2),'0.12');assert.equal(text(rat(3,8),2),'0.38');assert.equal(text(rat(-1,8),2),'-0.12');assert.equal(text(decimal('0001.2300')),'1.23');
  assert.equal(text(rat(1,3),48),'0.'+'3'.repeat(48));assert.throws(()=>decimal('1e2'));assert.throws(()=>rat(1,0));
});

test('six policies preserve independent daily accounting, complete lot income and disposals through correction and tender',async()=>{
  for(const method of referenceMethods)for(const knownBefore of [false,true]){
    const c=equityReference(983,method,true,true,knownBefore),before=referenceHash(c);
    const outcome=await evaluateReferenceInput(c.input,{moduleRoot});const result=compareReference(c,outcome);
    assert.equal(result.passed,true,JSON.stringify(result.differences));assert.equal(referenceHash(c),before);
    assert.equal(outcome.checkpoints.at(-1)!.lots.length,0);assert.equal(outcome.checkpoints.at(-1)!.disposals.length,3);assert.equal(outcome.checkpoints.at(-1)!.income.length,2);
  }
});

test('coupon recovery, full maturity and fund return-of-capital match independent per-lot expectations',async()=>{
  for(const c of [bondReference(921,true),fundReference(921),issuerBondReference()]){
    const result=compareReference(c,await evaluateReferenceInput(c.input,{moduleRoot}));assert.equal(result.passed,true,JSON.stringify(result.differences));
  }
  const apple=issuerBondReference();assert.equal(apple.checkpoints[1].expected.accounting[0].accruedIncome,'301.5');assert.equal(apple.checkpoints[1].expected.accounting[0].nav,'50294.8');
});

test('mixed portfolio reference agrees through one-event SQLite batches and full reopen with per-book capital',async()=>{
  const c=mixedReference(191);
  for(const mode of ['service','reopened'] as const){const outcome=await evaluateReferenceInput(c.input,{moduleRoot,mode});const result=compareReference(c,outcome);assert.equal(result.passed,true,JSON.stringify(result.differences));assert.equal(outcome.checkpoints[0].accounting.length,3);assert.equal(outcome.integrity!.rejectedWrites,2);assert.equal(outcome.integrity!.reopened,mode==='reopened')}
});

test('public statements and issuer example reconcile only declared external fields',async()=>{
  const references=externalReferences();assert.equal(references.length,3);
  for(const c of references){const result=compareReference(c,await evaluateReferenceInput(c.input,{moduleRoot}));assert.equal(result.passed,true,JSON.stringify(result.differences));assert.ok(c.scope.some(s=>/synthetic|hypothetical|reconstruction/i.test(s)))}
  assert.equal(references[0].checkpoints[1].expected.holdings,undefined);assert.equal(references[1].input.history,false);assert.equal(references[1].checkpoints[0].expected.lots!.length,7);
});

test('comparator rejects wrong cash, quantity, basis, income, realized history and return outputs',()=>{
  const c=equityReference(415,'FIFO',true),base=expectedOutcome(c);
  const mutations:[string,(o:ReferenceOutcome)=>void][]=[
    ['cash',o=>{o.checkpoints[0].accounting[0].cash='999'}],['quantity',o=>{o.checkpoints[0].lots[0].quantity='0'}],['basis',o=>{o.checkpoints[1].lots[0].cost='0'}],
    ['income',o=>{o.checkpoints[2].income[0].earnedIncome='0'}],['income identity',o=>{o.checkpoints[2].income[0].eventId='wrong'}],
    ['disposed basis',o=>{o.checkpoints[3].disposals[0].cost='0'}],['disposed fees',o=>{o.checkpoints[3].disposals[0].acquisitionFees='0'}],
    ['closed lot realization',o=>{o.checkpoints.at(-1)!.disposals.at(-1)!.realizedPnl='0'}],['return',o=>{o.timeWeightedReturn='NaN'}],
  ];
  assert.equal(compareReference(c,base).passed,true);
  for(const [label,mutate] of mutations){const output=structuredClone(base);mutate(output);assert.equal(compareReference(c,output).passed,false,label)}
});

test('comparator rejects missing, extra and duplicate identities even when monetary sums agree',()=>{
  const c=fundReference(311),base=expectedOutcome(c);
  for(const section of ['accounting','holdings','lots','income'] as const){const missing=structuredClone(base);missing.checkpoints[3][section].pop();assert.equal(compareReference(c,missing).passed,false,section+' missing');const extra=structuredClone(base);extra.checkpoints[3][section].push(structuredClone(extra.checkpoints[3][section][0]));assert.equal(compareReference(c,extra).passed,false,section+' extra')}
  const dup=structuredClone(base);dup.checkpoints[3].income[1]=structuredClone(dup.checkpoints[3].income[0]);assert.equal(compareReference(c,dup).passed,false);
});

test('printed monetary tolerance never applies to quantity, identifiers, nonfinite or synthetic ledger values',()=>{
  const c=externalReferences()[1],base=expectedOutcome(c);assert.equal(compareReference(c,base).passed,true);
  const money=structuredClone(base);money.checkpoints[0].lots[0].cost=text(add(decimal(base.checkpoints[0].lots[0].cost),rat(4,1000)));assert.equal(compareReference(c,money).passed,true);
  const quantity=structuredClone(base);quantity.checkpoints[0].lots[0].quantity=text(add(decimal(base.checkpoints[0].lots[0].quantity),rat(1,1000)));assert.equal(compareReference(c,quantity).passed,false);
  for(const bad of ['NaN','Infinity','1e2']){const invalid=structuredClone(base);invalid.checkpoints[0].lots[0].cost=bad;assert.equal(compareReference(c,invalid).passed,false)}
  const identifiers=equityReference(1,'FIFO');identifiers.checkpoints[0].expected.accounting[0].portfolioId='001';const actual=expectedOutcome(identifiers);actual.checkpoints[0].accounting[0].portfolioId='1';assert.equal(compareReference(identifiers,actual).passed,false);
  const loose=equityReference(1,'FIFO');loose.checkpoints[0].moneyTolerance='0.005';assert.throws(()=>compareReference(loose,expectedOutcome(loose)),/Synthetic ledger/);
});

test('seeded corpus is deterministic, includes correction knowledge cutoffs and independently specified mixed books',()=>{
  const a=generatedReferences(1031,30),b=generatedReferences(1031,30);assert.equal(referenceHash(a),referenceHash(b));assert.notEqual(referenceHash(a),referenceHash(generatedReferences(1032,30)));assert.ok(a.some(c=>c.input.knownAt));assert.ok(a.some(c=>c.family==='mixed-daily'));assert.deepEqual(new Set(a.filter(c=>c.family==='equity-lots').map(c=>c.input.method)),new Set(referenceMethods));
  assert.deepEqual(JSON.parse(JSON.stringify(a)),a);
});

test('reference CLI rejects unknown, duplicate, missing and nonintegral options',async()=>{
  for(const argv of [[],['--output'],['--output','a','--wat'],['--output','a','--output','b'],['--output','a','--cases','NaN'],['--output','a','--cases','1.5'],['--output','a','--legacy-only','--legacy-only']])assert.throws(()=>parseReferenceArguments(argv));
  for(const options of [{seed:-1},{seed:4294967296},{cases:Infinity},{cases:1001},{serviceEvery:0}])await assert.rejects(runReferenceValidation({output:'/tmp/unused-reference-invalid',...options}),/Reference options/);
});
