import assert from 'node:assert/strict';
import test from 'node:test';
import { Decimal } from 'decimal.js';
import type { CheckpointOutcome, OutcomeRow, ScenarioOutcome } from '../src/validation/scenario-contract.js';
import { compareScenarioOutcomes } from '../src/validation/scenario-compare.js';
import { generateScenario } from '../src/validation/scenario-oracle.js';

// These tests never instantiate an implementation adapter. They attack the
// output boundary using an independently calculated, mixed-asset corpus.
const corpus = generateScenario(42, 'mixed', 'POOLED_AVERAGE');
const expected = corpus.expected;
const Exact = Decimal.clone({ precision: 512, rounding: Decimal.ROUND_HALF_EVEN });
const tables = ['accounting', 'holdings', 'lots', 'disposals', 'income', 'basis', 'journalAccounts'] as const;
type Table = typeof tables[number];

function rows(outcome: ScenarioOutcome, table: Table, predicate: (row: OutcomeRow) => boolean = () => true): OutcomeRow[] {
  const checkpoint = outcome.checkpoints.find(point => point[table].some(predicate));
  assert.ok(checkpoint, `fixture must contain ${table} rows`);
  return checkpoint[table];
}
function selected(outcome: ScenarioOutcome, table: Table, field: string): OutcomeRow {
  const candidates = rows(outcome, table, row => typeof row[field] === 'string' && new Exact(row[field] as string).gt(0));
  const found = candidates.find(row => typeof row[field] === 'string' && new Exact(row[field] as string).gt(0));
  assert.ok(found, `fixture must contain a positive ${table}.${field}`);
  return found;
}
function add(row: OutcomeRow, field: string, delta = '0.000000000000000001') {
  assert.equal(typeof row[field], 'string');
  row[field] = new Exact(row[field] as string).add(delta).toFixed();
}
function rejects(mutate: (actual: ScenarioOutcome) => void, path: string) {
  const actual = structuredClone(expected);
  mutate(actual);
  const comparison = compareScenarioOutcomes(expected, actual);
  assert.equal(comparison.passed, false, `undetected output defect: ${path}`);
  assert.ok(comparison.checks > 0);
  assert.ok(comparison.failures.some(failure => failure.path.includes(path)), JSON.stringify(comparison.failures));
}

test('scenario boundary accepts independent outcomes, row permutations and equivalent decimal spellings', () => {
  const actual = structuredClone(expected);
  for (const checkpoint of actual.checkpoints) for (const table of tables) checkpoint[table].reverse();
  actual.performance.reverse();
  actual.checkpoints.reverse();
  const cash = selected(actual, 'accounting', 'cash');
  cash.cash = String(cash.cash).includes('.') ? `${cash.cash}0` : `${cash.cash}.0`;
  const result = compareScenarioOutcomes(expected, actual);
  assert.equal(result.passed, true, JSON.stringify(result.failures));
  assert.ok(result.checks > 1000, 'complex fixture must exercise many report values');
});

for (const [table, field] of [
  ['accounting', 'cash'], ['accounting', 'fees'], ['accounting', 'realizedPnl'],
  ['holdings', 'quantity'], ['holdings', 'costBasis'], ['lots', 'cost'],
  ['disposals', 'cost'], ['disposals', 'fees'], ['income', 'recoveredAccrued'],
  ['basis', 'adjustment'], ['journalAccounts', 'debit'],
] as const) {
  test(`scenario boundary rejects a single ledger quantum in ${table}.${field}`, () => {
    rejects(actual => add(selected(actual, table, field), field), field);
  });
}

test('scenario boundary rejects wrong acquisition-lot basis even when its position total is preserved', () => {
  rejects(actual => {
    let pair: [OutcomeRow, OutcomeRow] | undefined;
    for (const checkpoint of actual.checkpoints) {
      for (const a of checkpoint.lots) {
        const b = checkpoint.lots.find(row => row !== a && row.portfolioId === a.portfolioId &&
          row.instrumentId === a.instrumentId && new Exact(String(row.cost)).gt('0.000000000000000001'));
        if (b) { pair = [a, b]; break; }
      }
      if (pair) break;
    }
    assert.ok(pair, 'fixture needs two acquisition lots in the same position');
    add(pair[0], 'cost');
    add(pair[1], 'cost', '-0.000000000000000001');
  }, '.cost');
});

for (const table of tables) {
  test(`scenario boundary rejects missing and duplicate ${table} rows`, () => {
    rejects(actual => { rows(actual, table).pop(); }, table);
    rejects(actual => { const list = rows(actual, table); list.push(structuredClone(list[0])); }, table);
  });
}

test('scenario boundary rejects missing and duplicate checkpoint and performance identities', () => {
  rejects(actual => { actual.checkpoints.pop(); }, 'checkpoints');
  rejects(actual => { actual.checkpoints.push(structuredClone(actual.checkpoints[0])); }, 'checkpoints');
  rejects(actual => { actual.performance.pop(); }, 'performance');
  rejects(actual => { actual.performance.push(structuredClone(actual.performance[0])); }, 'performance');
});

test('scenario boundary closes every object schema and rejects wrong acquisition identities', () => {
  rejects(actual => { delete rows(actual, 'accounting')[0].cash; }, '.fields');
  rejects(actual => { rows(actual, 'holdings')[0].undocumentedValue = '0'; }, '.fields');
  rejects(actual => { Object.assign(actual, { undocumentedReport: [] }); }, '$.fields');
  rejects(actual => { delete (actual.checkpoints[0] as Partial<CheckpointOutcome>).income; }, '.fields');
  rejects(actual => { rows(actual, 'lots')[0].lotId = 'unrecognized-acquisition'; }, 'lots');
  rejects(actual => { rows(actual, 'holdings')[0].portfolioId = 'unrecognized-portfolio'; }, 'holdings');
});

test('scenario boundary rejects malformed, nonfinite and incorrectly typed financial outputs', () => {
  for (const value of ['NaN', 'Infinity', '-Infinity', '1e5', ' 100 ', '', 100, null]) {
    rejects(actual => { rows(actual, 'accounting')[0].cash = value; }, '.cash');
  }
});

test('scenario boundary limits fractional report tolerance without masking a ledger quantum', () => {
  const actual = structuredClone(expected);
  add(selected(actual, 'accounting', 'nav'), 'nav', '0.' + '0'.repeat(139) + '1');
  assert.equal(compareScenarioOutcomes(expected, actual).passed, true);
  rejects(broken => add(selected(broken, 'accounting', 'nav'), 'nav'), '.nav');
  rejects(broken => add(selected(broken, 'holdings', 'accruedIncome'), 'accruedIncome'), '.accruedIncome');
});

test('scenario boundary rejects performance that treats external capital as investment return', () => {
  rejects(actual => {
    const performance = actual.performance.find(row => row.portfolioId !== 'CONSOLIDATED');
    assert.ok(performance);
    const navs = expected.checkpoints.map(point => point.accounting.find(row => row.portfolioId === performance.portfolioId));
    assert.ok(navs.every(Boolean));
    const opening = String(navs[0]!.nav), closing = String(navs.at(-1)!.nav);
    assert.ok(corpus.input.checkpoints.slice(1).some(point => new Exact(point.externalFlows[performance.portfolioId] ?? '0').abs().gt(0)),
      'fixture must contain an external capital movement after inception');
    // Gross NAV growth is the observable error made by omitting flow removal.
    const grossReturn = new Exact(closing).div(opening).sub(1).toFixed();
    assert.ok(new Exact(grossReturn).sub(performance.twr).abs().gt('0.0000000000000000000000000001'));
    performance.twr = grossReturn;
  }, '.twr');
});

test('scenario boundary distinguishes declared TWR precision from material return defects', () => {
  const actual = structuredClone(expected);
  actual.performance[0].twr = new Exact(actual.performance[0].twr).add('0.000000000000000000000000000001').toFixed();
  assert.equal(compareScenarioOutcomes(expected, actual).passed, true);
  rejects(broken => { broken.performance[0].twr = new Exact(broken.performance[0].twr).add('0.000000000000000001').toFixed(); }, '.twr');
});
