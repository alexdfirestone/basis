import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountingEngine, createHistoricalCursor, ReplayRequiredError, selectEvents } from '../src/core/engine.js';
import type { AccountingEvent, Instrument } from '../src/core/types.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';

const day = (n:number) => '2025-01-' + String(n).padStart(2,'0');
function deposit(id:string, n:number, amount:string):AccountingEvent {
  return {id,type:'DEPOSIT',portfolioId:'P',effectiveDate:day(n),recordedAt:day(n)+'T12:00:00Z',amount};
}

test('history cursor owns its selected events and reports through monotone closes', () => {
  const first = deposit('first',1,'100'), second = deposit('second',2,'5');
  const seen:string[][] = [];
  const cursor = createHistoricalCursor([], [second,first,{...first}], {}, {}, (date,id,type) => {
    seen.push([date,id,type]);
    second.amount = '999'; // The detached selected terms predate this visitor.
  });
  assert.deepEqual(seen,[[day(1),'P','DEPOSIT'],[day(2),'P','DEPOSIT']]);
  assert.deepEqual(Object.keys(cursor).sort(), ['advanceThrough','instruments','modules','states']);
  cursor.advanceThrough(day(1));
  assert.equal(cursor.states.get('P')!.cash,'100');
  cursor.advanceThrough(day(1));
  cursor.advanceThrough(day(2));
  assert.equal(cursor.states.get('P')!.cash,'105');
  assert.throws(()=>cursor.advanceThrough(day(1)),/backwards/);
});

test('a failed event cannot be skipped by retrying the cursor at a later date', () => {
  const withdrawal:AccountingEvent = {...deposit('withdraw',2,'6'),type:'WITHDRAWAL'};
  const cursor = createHistoricalCursor([], [deposit('open',1,'5'),withdrawal,deposit('late',3,'7')], {}, {}, ()=>{});
  assert.throws(()=>cursor.advanceThrough(day(2)),/Insufficient cash/);
  assert.throws(()=>cursor.advanceThrough(day(3)),/Insufficient cash/);
  assert.equal(cursor.states.get('P')!.cash,'5');
});

test('history validates duplicate identities across horizons and flow ordering before catalog construction', () => {
  const invalid:Instrument = {id:'FX:bad',currency:'USD',name:'invalid',assetClass:'equity'};
  const hidden = deposit('hidden',4,'5'), open = deposit('open',1,'1');
  const marks = {flowTiming:'end-of-day' as const,knownAt:day(3)+'T23:59:59Z',
    checkpoints:[{date:day(1),prices:{}},{date:day(3),prices:{}}]};
  assert.throws(()=>ledgerHistory([invalid],[open,hidden,{...hidden,amount:'9'}],marks),/Conflicting duplicate event hidden/);
  assert.throws(()=>ledgerHistory([invalid],[open,deposit('flow',2,'1')],marks),/External flow requires a closing checkpoint/);
  assert.throws(()=>ledgerHistory([invalid],[open,deposit('flow',3,'1'),
    {...deposit('div',3,'1'),type:'DIVIDEND'}],marks),/End-of-day external flow precedes/);
});

test('ordinary append, replay and prepared batches retain correction and exact duplicate semantics', () => {
  const engine = new AccountingEngine([]), open = deposit('open',1,'5');
  engine.apply(open);
  engine.apply({...open});
  assert.equal(engine.states.get('P')!.cash,'5');
  assert.throws(()=>engine.apply({...open,amount:'6'}),/Conflicting duplicate/);
  const revision = {...open,id:'revised',supersedes:'open',amount:'7',recordedAt:day(2)+'T12:00:00Z'};
  assert.throws(()=>engine.apply(revision),ReplayRequiredError);
  assert.throws(()=>engine.prepareBatch([deposit('new',2,'10'),revision]),ReplayRequiredError);
  assert.equal(engine.states.get('P')!.cash,'5');
  engine.replay([open,revision]);
  engine.apply({...revision});
  assert.equal(engine.states.get('P')!.cash,'7');
  assert.throws(()=>engine.apply({...revision,amount:'8'}),/Conflicting duplicate/);
  const append = deposit('new',2,'10');
  const staged = engine.prepareBatch([append,{...append}]);
  assert.equal(engine.states.get('P')!.cash,'7');
  staged.commit();
  engine.apply({...append});
  assert.equal(engine.states.get('P')!.cash,'17');
  assert.throws(()=>engine.prepareBatch([{...append,amount:'11'}]),/Conflicting duplicate/);
});

test('malformed specific-lot references retain their selection-time error before any flow validation', () => {
  const sale:AccountingEvent = {...deposit('sale',3,'1'),type:'SELL',lotSelections:[{lotId:7 as unknown as string,quantity:'1'}]};
  assert.throws(()=>selectEvents([sale]),TypeError);
  let visits = 0;
  assert.throws(()=>createHistoricalCursor([], [deposit('open',1,'1'),sale], {}, {}, ()=>{visits++}),TypeError);
  assert.equal(visits,0);
});
