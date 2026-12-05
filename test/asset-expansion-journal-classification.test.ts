import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountingEngine} from '../src/core/engine.js';
import {getExpansionFixtures,type ExpansionFixture} from '../src/validation/expansion-fixtures.js';
import {getTermFixtures} from '../src/validation/term-fixtures.js';

const fixtures=[...getExpansionFixtures(),...getTermFixtures()];
const load=(id:string)=>{const f=fixtures.find(f=>f.id===id)!,engine=new AccountingEngine(f.instruments,f.options);engine.replay(f.events);return engine.states.get('P')!};
const order=(rows:unknown[][])=>rows.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));

test('fund declaration preserves exact income classifications, per-lot ROC caps and journal accounts',()=>{
  const state=load('fund-entitlement');
  const actual=state.journals.filter(j=>j.eventId==='declaration').map(j=>[j.account,j.lotId??null,j.debit,j.credit]);
  assert.deepEqual(order(actual),order([
    ['ordinary_distribution_income','A','0','2'],['capital_gain_distribution_income','A','0','1'],
    ['realized_pnl','A','0','2'],['investments','A','0','2'],
    ['ordinary_distribution_income','B','0','3'],['capital_gain_distribution_income','B','0','1.5'],
    ['investments','B','0','6'],['distribution_receivable',null,'17.5','0'],
  ]));
  assert.deepEqual(order(state.lotIncome!.map(r=>[r.lotId,r.type,r.quantity,r.grossAmount,r.recoveredAccrued,r.earnedIncome,r.excessGain??null])),order([
    ['A','FUND_ORDINARY','2','2','0','2',null],['A','FUND_CAPITAL_GAIN','2','1','0','1',null],['A','FUND_RETURN_OF_CAPITAL','2','4','0','0','2'],
    ['B','FUND_ORDINARY','3','3','0','3',null],['B','FUND_CAPITAL_GAIN','3','1.5','0','1.5',null],['B','FUND_RETURN_OF_CAPITAL','3','6','0','0','0'],
  ]));
  assert.deepEqual(order(state.basisAdjustments!.map(r=>[r.lotId,r.reason,r.oldCost,r.newCost,r.adjustment])),order([
    ['A','FUND_RETURN_OF_CAPITAL','2','0','-2'],['B','FUND_RETURN_OF_CAPITAL','24','18','-6'],
  ]));
});

test('discount income is posted to investments and income without a cash or market-value entry',()=>{
  const state=load('discount-halfway');
  assert.deepEqual(order(state.journals.filter(j=>j.eventId==='accrete').map(j=>[j.account,j.lotId??null,j.debit,j.credit])),order([
    ['investments','D1','10','0'],['discount_income','D1','0','10'],
  ]));
  assert.deepEqual(state.lotIncome!.map(r=>[r.type,r.lotId,r.grossAmount,r.earnedIncome]),[['DISCOUNT_ACCRETION','D1','10','10']]);
});

test('futures collateral and settled variation use separate accounts with correct signs',()=>{
  const state=load('future-long-mark');
  assert.deepEqual(order(state.journals.filter(j=>j.eventId==='margin').map(j=>[j.account,j.debit,j.credit])),order([
    ['margin_collateral','100','0'],['cash','0','100'],
  ]));
  assert.deepEqual(order(state.journals.filter(j=>j.eventId==='mark').map(j=>[j.account,j.lotId??null,j.debit,j.credit])),order([
    ['cash','opening','60','0'],['realized_pnl','opening','0','60'],
  ]));
});

test('repo maturity distinguishes principal repayment from borrower expense and lender income',()=>{
  const borrower=load('repo-borrow-close'),lender=load('repo-lend-close');
  assert.deepEqual(order(borrower.journals.filter(j=>j.eventId==='close').map(j=>[j.account,j.debit,j.credit])),order([
    ['cash','0','1020'],['repo_principal','1000','0'],['income','20','0'],
  ]));
  assert.deepEqual(order(lender.journals.filter(j=>j.eventId==='close').map(j=>[j.account,j.debit,j.credit])),order([
    ['cash','1020','0'],['repo_principal','0','1000'],['income','0','20'],
  ]));
  assert.equal(borrower.lotIncome!.at(-1)!.earnedIncome,'-20');assert.equal(lender.lotIncome!.at(-1)!.earnedIncome,'20');
});
