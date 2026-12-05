import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceBooks, performanceSizes, type PerformanceSize } from '../src/data/performance-workloads.js';
import { runPerformanceWorkload } from '../src/research/performance-workloads.js';
import { moneyWeightedReturn, timeWeightedReturn } from '../src/reports/reports.js';

test('standalone histories cover drawdowns, flow directions and independent known investor rates', () => {
  const books = [...performanceBooks('small')];
  assert.equal(books.length, performanceSizes.small.books);
  for (const book of books) {
    assert.ok(book.periods.every((p,i) => Number(p.closingNav) > 0 && (!i || p.openingNav === book.periods[i-1].closingNav)));
    assert.ok(book.valuationDates.every((date,i) => !i || date > book.valuationDates[i-1]));
    assert.ok(Math.abs(Number(timeWeightedReturn(book.periods)) - Number(book.expectedTwr)) < 1e-14);
    assert.ok(Math.abs(moneyWeightedReturn(book.flows, -.25, .5) - book.annualRate) < 1e-11);
  }
  assert.ok(books.some(b => b.annualRate === 0) && books.some(b => b.annualRate < 0));
  const monthly = books[1].periods;
  assert.ok(monthly.some(p => Number(p.externalFlowAtEnd) < 0) && monthly.some(p => Number(p.externalFlowAtEnd) > 0));
  assert.ok(Number(books[2].periods[0].closingNav) - Number(books[2].periods[0].externalFlowAtEnd) < Number(books[2].periods[0].openingNav));
});

test('workload sizes stream progressively longer books and reject invalid configurations', () => {
  for (const size of ['small','medium','large'] as const) {
    const first = performanceBooks(size).next().value!;
    assert.equal(first.periods.length, performanceSizes[size].periods);
    assert.equal(first.flows.length, performanceSizes[size].flows);
  }
  assert.throws(() => performanceBooks('huge' as PerformanceSize).next());
  for (const seed of [-1, Infinity, 1.5, 2 ** 32]) assert.throws(() => performanceBooks('small', seed).next());
});

test('workload digests are repeatable and respond to seed changes', () => {
  const a = runPerformanceWorkload('small', 0), b = runPerformanceWorkload('small', 0);
  assert.equal(a.inputSha256, b.inputSha256);
  assert.equal(a.outputSha256, b.outputSha256);
  assert.notEqual(a.inputSha256, runPerformanceWorkload('small', 1).inputSha256);
});

test('performance diagnostics preserve failed runs and identify the executed sources', () => {
  const failed = runPerformanceWorkload('small', -1);
  assert.equal(failed.status, 'failed');
  assert.match(failed.failure!.message, /seed/);
  assert.equal(failed.failure!.stage, 'generation');
  assert.equal(failed.books, 0);
  assert.equal(Object.keys(failed.sources).length, 4);
  assert.ok(Object.values(failed.sources).every(hash => /^[0-9a-f]{64}$/.test(hash)));
  const passed = runPerformanceWorkload('small');
  assert.equal(passed.status, 'passed');
  assert.equal(Object.values(passed.byShape).reduce((s, v) => s + v.periods, 0), passed.periods);
  assert.ok(passed.kernelMs.firstPass.twr > 0 && passed.kernelMs.immediateRepeat.xirr > 0);
});
