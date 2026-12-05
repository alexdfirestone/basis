import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountingEngine,ReplayRequiredError } from '../src/core/engine.js';
import { ledgerHistory } from '../src/reports/ledger-history.js';
import type { AccountingEvent,Instrument } from '../src/core/types.js';

const fund=(id:string):Instrument=>({id,assetClass:'fund',name:id,currency:'USD'});
const events=(prefix:string,portfolioId:string,instrumentId:string):AccountingEvent[]=>{
  const event=(id:string,type:AccountingEvent['type'],date:string,terms:Partial<AccountingEvent>):AccountingEvent=>({id:prefix+id,portfolioId,type,effectiveDate:date,recordedAt:'2025-01-01T00:00:00Z',...terms});
  return [event('deposit','DEPOSIT','2025-01-01',{amount:'100'}),event('buy','BUY','2025-01-01',{instrumentId,quantity:'10',price:'10',settlementDate:'2025-01-01'}),
    event('settle','SETTLE','2025-01-01',{tradeId:prefix+'buy'}),event('declare','FUND_DISTRIBUTION','2025-01-02',{instrumentId,ordinaryPerShare:'1',capitalGainPerShare:'0',returnOfCapitalPerShare:'0',payDate:'2025-01-03'})];
};
for(const shape of ['portfolios','instruments'] as const)test(`historical same-day fund declarations across ${shape} preserve prior-close ownership`,()=>{
  const a=events('a:','P1','F1'),b=events('b:',shape==='portfolios'?'P2':'P1',shape==='portfolios'?'F1':'F2');
  const instruments=shape==='portfolios'?[fund('F1')]:[fund('F1'),fund('F2')];
  const history=ledgerHistory(instruments,[...a,...b],{flowTiming:'end-of-day',checkpoints:[{date:'2025-01-01',prices:{F1:'10',F2:'10'}},{date:'2025-01-02',prices:{F1:'9',F2:'9'}}]});
  assert.equal(history.timeWeightedReturn,'0');assert.equal(history.snapshots[1].nav,'200');
  assert.equal(history.periods[0].pnlComponents.recognizedIncome,'20');assert.equal(history.periods[0].pnlComponents.unrealized,'-20');
});
test('prepared declaration batches preserve phase state; a declaration after ordinary activity still requires replay',()=>{
  const a=events('a:','P1','F1'),b=events('b:','P1','F2'),engine=new AccountingEngine([fund('F1'),fund('F2')]);
  engine.replay([...a.slice(0,3),...b.slice(0,3)]);
  engine.prepareBatch([a[3],b[3]]).commit();
  assert.equal(engine.states.get('P1')!.receivable,'20');
  engine.apply({...a[0],id:'late-capital',effectiveDate:'2025-01-02',amount:'1'});
  assert.throws(()=>engine.apply({...a[3],id:'late-declaration'}),ReplayRequiredError);
  assert.equal(engine.states.get('P1')!.receivable,'20');
});
