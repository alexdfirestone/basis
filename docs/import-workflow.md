# Import, report and reconcile

The versioned workflow uses the existing engine and SQLite event store. It does not calculate a parallel set of accounting balances in the import adapter. The frozen synthetic qualification book demonstrates a larger example; this page explains the HTTP contract.

## Requests and results

| Request | Successful result |
|---|---|
| `POST /v1/imports/validate` with `{packet}` | HTTP 200 with `valid`, `packetDigest`, `auditHead`, `errors` and, when valid, row counts. |
| `POST /v1/imports/commit` with `{packet, packetDigest, expectedHead, idempotencyKey}` | HTTP 201 with the durable import receipt, previous/current heads and counts. |
| `POST /v1/reports/accounting` and other supported report kinds | HTTP 200 with the pinned report, input/report digests, supplied valuation inputs and import lineage. |
| `POST /v1/reconciliations` | HTTP 200 with individual comparisons, observation digest, report and `coverage: "submitted-fields"`. |

A packet contains `adapterVersion`, `instruments`, `openingEvents` and `events`. Every array entry is `{source, value}`. `source` contains a lowercase SHA-256 string, a positive page number and a row locator. `value` follows the relevant instrument or event schema. Opening-custody events belong only in `openingEvents`; ordinary activity belongs in `events`.

Validation applies the packet to a private SQLite backup and leaves the live ledger unchanged. The backup consumes disk space approximately proportional to the current database; this initial implementation favors isolation over very-large-import throughput. Commit repeats validation within its write transaction and checks the expected head. A successful validation is not a reservation against subsequent writes.

The durable head has the form `sequence:sha256`. Use the head returned by validation for a new commit, and the committed receipt's head for subsequent pinned reports. Do not use a connection-local cache revision as the public head.

Identical retries must retain the original packet, digest, idempotency key and `expectedHead`; they return the original receipt even if later writes have advanced the ledger. A different submission under that key, mismatched digest, or stale head on a new submission returns HTTP 409. Invalid request syntax or accounting semantics returns HTTP 400. Invalid validation packets normally return HTTP 200 with `valid: false`; always inspect that field.

## Small runnable example

Start the server with `npm start`. In another terminal at the repository root, run the following Node 24 client. It creates a unique synthetic cash-only portfolio, validates and imports its opening balance, retries the same commit, then reconciles its reported cash. Set `PORT` and `PORTFOLIO_WRITE_TOKEN` in the client environment to match a non-default server configuration.

```sh
node --input-type=module <<'JS'
import {createHash, randomUUID} from 'node:crypto';

const portfolioId = `example-${randomUUID()}`;
const document = JSON.stringify({portfolioId, date: '2025-01-01', cash: '100.00'});
const source = {
  sha256: createHash('sha256').update(document).digest('hex'),
  page: 1,
  row: 'opening-cash'
};
const packet = {
  adapterVersion: 'documentation-v1',
  instruments: [],
  openingEvents: [{source, value: {
    id: `${portfolioId}-opening`, portfolioId, type: 'OPENING_CUSTODY',
    effectiveDate: '2025-01-01', recordedAt: '2025-01-01T00:00:00Z',
    openingCustody: {currency: 'USD', cash: '100.00', sourceRef: 'synthetic-example', lots: []}
  }}],
  events: []
};
const base = `http://127.0.0.1:${process.env.PORT ?? '3000'}`;
async function post(path, body) {
  const headers = {'content-type': 'application/json'};
  if (process.env.PORTFOLIO_WRITE_TOKEN) headers.authorization = `Bearer ${process.env.PORTFOLIO_WRITE_TOKEN}`;
  const response = await fetch(base + path, {method: 'POST', headers, body: JSON.stringify(body)});
  const result = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(result));
  return result;
}
const validation = await post('/v1/imports/validate', {packet});
if (!validation.valid) throw new Error(JSON.stringify(validation.errors));
const commit = {
  packet, packetDigest: validation.packetDigest,
  expectedHead: validation.auditHead, idempotencyKey: portfolioId
};
const receipt = await post('/v1/imports/commit', commit);
await post('/v1/imports/commit', commit);
const result = await post('/v1/reconciliations', {
  expectedHead: receipt.auditHead,
  report: {kind: 'accounting', input: {
    asOf: '2025-01-01', portfolioIds: [portfolioId], prices: {}, includeJournals: true
  }},
  observations: [{
    path: ['portfolios', {where: {portfolioId}}, 'cash'],
    expected: '100.00', tolerance: '0', unit: 'USD', source
  }]
});
if (!result.passed) throw new Error(JSON.stringify(result.comparisons));
console.log(JSON.stringify({receipt, coverage: result.coverage, comparisons: result.comparisons}, null, 2));
JS
```

The example's `passed` result covers cash in that one synthetic portfolio. It makes no claim about tax lots, income or investment performance.

## Opening lots and reports

Each opening lot identifies its instrument and source lot, acquisition date, original and remaining quantity, original and remaining basis, and source reference. Bond openings additionally distinguish historical acquisition interest from the accrued carrying amount at the opening cutoff. The first import profile supports plain USD equities, funds and fixed-coupon bonds; unsupported profiles are rejected rather than approximated.

Versioned report kinds are `accounting`, `holdings`, `tax-lots`, `bundle` and `ledger-history`. Supply `expectedHead` alongside the normal report input. Inputs use explicit prices or historical checkpoints. Historical performance requires an explicit `flowTiming` convention; beginning-of-day and end-of-day external flows produce different return factors. Read the matching schema rather than assuming a broker's date convention.

Reconciliation paths select string keys, array indexes or unique row matches such as `{where: {portfolioId: "P1"}}`. Each observed numeric value has a decimal-string expected value, a nonnegative decimal tolerance and provenance. Missing, ambiguous or nonnumeric fields fail the comparison. Duplicate paths are rejected. Choose tolerances according to the accounting/report convention, not to hide unexplained differences.

## What provenance proves

The packet digest binds the submitted values and source metadata. Import receipts are anchored to the ledger's audit chain so the retained metadata can be checked against the same recorded head. Detecting wholesale replacement of a database additionally requires an independently retained head or backup.

This does not fetch or authenticate an external document. A supplied source hash is an assertion by the importing adapter; preserve the actual source file and verify its bytes outside this API when external evidence is required. Report lineage identifies retained import receipts, and valuation inputs identify which prices were supplied by the caller.

Opening observations, subsequent events, valuation inputs and expected comparison values are different roles. Never insert an expected closing value as a balancing event. A submitted-field pass is not proof that the observations cover the entire account.
