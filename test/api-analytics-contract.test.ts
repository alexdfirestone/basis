import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServer, type ApiAccess } from '../src/api/server.js';
import { EventStore } from '../src/api/store.js';

interface Reply { status: number; body: Record<string, any> }
interface Client {
  post: (route: string, body: unknown, token?: string) => Promise<Reply>;
  raw: (route: string, body: string, token?: string) => Promise<Reply>;
}
async function withServer(run: (client: Client) => Promise<void>): Promise<void> {
  const store = new EventStore(':memory:');
  // Older control trees ignore a third argument; optimized trees expose these
  // service options. Stateless analytics must retain the same HTTP contract.
  const configured = makeServer as (store: EventStore, access?: ApiAccess,
    options?: { maxEntries: number; maxBytes: number; maxProjectionEvents: number }) => ReturnType<typeof makeServer>;
  const server = configured(store, { readToken: 'analytics-read', writeToken: 'analytics-write' },
    { maxEntries: 1, maxBytes: 64 * 1024, maxProjectionEvents: 2048 });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const raw = async (route: string, body: string, token = 'analytics-read'): Promise<Reply> => {
      const response = await fetch(base + '/reports/' + route, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body,
      });
      assert.match(response.headers.get('content-type') ?? '', /application\/json/);
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    await run({ raw, post: (route, body, token) => raw(route, JSON.stringify(body), token) });
    assert.deepEqual(store.events(), [], 'Standalone analytics must not create accounting events');
    assert.deepEqual(store.instruments(), [], 'Standalone analytics must not create instruments');
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
}
function close(actual: unknown, expected: number, tolerance = 1e-11): void {
  assert.equal(typeof actual, 'number');
  const numeric = actual as number;
  assert.ok(Number.isFinite(numeric) && Math.abs(numeric - expected) <= tolerance,
    `${String(actual)} differs from independently specified ${expected}`);
}

test('analytics HTTP: TWR removes contributions and withdrawals and preserves sub-double decimal returns', async () => {
  await withServer(async client => {
    const result = await client.post('twr', [
      { openingNav: '100', closingNav: '160', externalFlowAtEnd: '50' },
      { openingNav: '160', closingNav: '104', externalFlowAtEnd: '-40' },
      { openingNav: '104', closingNav: '132.6', externalFlowAtEnd: '18.2' },
    ]);
    // Independent period gains are +10%, -10%, +10%: 1.1 × .9 × 1.1 − 1.
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { return: '0.089' });
    const precise = await client.post('twr', [{
      openingNav: '9007199254740992', closingNav: '9007199254740992.009007199254740992', externalFlowAtEnd: '0',
    }]);
    assert.equal(precise.status, 200);
    assert.deepEqual(precise.body, { return: '0.000000000000000001' });
    const cancellation = await client.post('twr', [{
      openingNav: '100', closingNav: '9007199254740993', externalFlowAtEnd: '9007199254740893',
    }]);
    assert.equal(cancellation.status, 200);
    assert.deepEqual(cancellation.body, { return: '0' });
  });
});

test('analytics HTTP: XIRR resolves dated contributions and cancellation without depending on order or scale', async () => {
  await withServer(async client => {
    const flows = [
      { date: '2025-01-01', amount: -1000 },
      { date: '2026-01-01', amount: -500 },
      { date: '2027-01-01', amount: 1760 },
    ];
    // At 10%, the first contribution grows to 1210 and the second to 550.
    for (const supplied of [flows, [...flows].reverse(), flows.map(flow => ({ ...flow, amount: flow.amount * 1e-120 }))]) {
      const result = await client.post('xirr', supplied);
      assert.equal(result.status, 200);
      assert.deepEqual(Object.keys(result.body), ['return']);
      close(result.body.return, 0.1, 1e-10);
    }
    const cancellation = await client.post('xirr', [
      { date: '2025-01-01', amount: 1e200 },
      { date: '2025-01-01', amount: -100 },
      { date: '2025-01-01', amount: -1e200 },
      { date: '2026-01-01', amount: 110 },
    ]);
    assert.equal(cancellation.status, 200);
    close(cancellation.body.return, 0.1, 1e-10);
  });
});

test('analytics HTTP: Brinson allocation, selection and interaction reconcile to literal active return', async () => {
  await withServer(async client => {
    const result = await client.post('attribution', [
      { portfolioWeight: 0.6, benchmarkWeight: 0.5, portfolioReturn: 0.12, benchmarkReturn: 0.1 },
      { portfolioWeight: 0.4, benchmarkWeight: 0.5, portfolioReturn: 0.03, benchmarkReturn: 0.04 },
    ]);
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.body).sort(), ['activeReturn', 'allocation', 'interaction', 'selection']);
    close(result.body.allocation, 0.006);
    close(result.body.selection, 0.005);
    close(result.body.interaction, 0.003);
    // Portfolio return is 8.4%; benchmark return is 7%.
    close(result.body.activeReturn, 0.014);
  });
});

test('analytics HTTP: coupon bond price, duration and convexity match independently reduced rational values', async () => {
  await withServer(async client => {
    const cashflows = [{ years: 1, amount: 5 }, { years: 2, amount: 105 }];
    const par = await client.post('bond-analytics', { cashflows, yieldRate: 0.05 });
    assert.equal(par.status, 200);
    assert.deepEqual(Object.keys(par.body).sort(), ['convexity', 'dirtyPrice', 'macaulayDuration', 'modifiedDuration']);
    close(par.body.dirtyPrice, 100);
    close(par.body.macaulayDuration, 41 / 21);
    close(par.body.modifiedDuration, 820 / 441);
    close(par.body.convexity, 48800 / 9261);
    const zeroYield = await client.post('bond-analytics', { cashflows, yieldRate: 0 });
    assert.equal(zeroYield.status, 200);
    close(zeroYield.body.dirtyPrice, 110);
    close(zeroYield.body.macaulayDuration, 43 / 22);
    close(zeroYield.body.modifiedDuration, 43 / 22);
    close(zeroYield.body.convexity, 64 / 11);
  });
});

test('analytics HTTP: malformed and financially undefined inputs return JSON errors and leave the server usable', async () => {
  await withServer(async client => {
    const badInputs: [string, unknown][] = [
      ['twr', []],
      ['twr', [{ openingNav: '0', closingNav: '100', externalFlowAtEnd: '100' }]],
      ['twr', [{ openingNav: 100, closingNav: '110', externalFlowAtEnd: '0' }]],
      ['xirr', [{ date: '2025-02-30', amount: -100 }, { date: '2026-03-02', amount: 110 }]],
      ['xirr', [{ date: '2025-01-01', amount: -100 }, { date: '2025-01-01', amount: 100 }]],
      ['xirr', [{ date: '2025-01-01', amount: '-100' }, { date: '2026-01-01', amount: 110 }]],
      ['attribution', [{ portfolioWeight: 0.5, benchmarkWeight: 1, portfolioReturn: 0.1, benchmarkReturn: 0.1 }]],
      ['bond-analytics', { cashflows: [{ years: 1, amount: 100 }], yieldRate: -1 }],
      ['bond-analytics', { cashflows: [{ years: 0, amount: 100 }], yieldRate: 0.05 }],
    ];
    for (const [route, body] of badInputs) {
      const result = await client.post(route, body);
      assert.equal(result.status, 400, route);
      assert.deepEqual(Object.keys(result.body), ['error']);
      assert.equal(typeof result.body.error, 'string');
      assert.ok(result.body.error.length > 0);
    }
    for (const route of ['twr', 'xirr', 'attribution', 'bond-analytics']) {
      const malformed = await client.raw(route, '{');
      assert.equal(malformed.status, 400, route);
      assert.equal(typeof malformed.body.error, 'string');
    }
    const nonfinite = await client.raw('attribution', '[{"portfolioWeight":1,"benchmarkWeight":1,"portfolioReturn":1e309,"benchmarkReturn":0}]');
    assert.equal(nonfinite.status, 400);
    assert.equal(typeof nonfinite.body.error, 'string');
    const valid = [{ openingNav: '100', closingNav: '110', externalFlowAtEnd: '0' }];
    const unauthenticated = await client.post('twr', valid, '');
    assert.equal(unauthenticated.status, 401);
    assert.equal(typeof unauthenticated.body.error, 'string');
    const recovered = await client.post('twr', valid);
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.body, { return: '0.1' });
  });
});
