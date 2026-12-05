# Incremental historical accounting reports

The incremental projector reuses validated accounting state and valuations across changed historical queries. The canonical `ledgerHistory` remains the full-replay reference. The [research campaign](../artifacts/incremental-history-20261201/RESULTS.md) records the experiments and limits.

## API and defaults

`AccountingService.ledgerHistoryJson(input)` uses a bounded projector behind the existing serialized-response cache. Identical service requests can already return cached JSON. Checkpoints help changed requests, including appended events, revised prices, portfolio subsets and some corrections.

```ts
const service = new AccountingService(store, {
  historyCheckpointStride: 16,
  maxHistoryCheckpoints: 16,
  maxHistoryEvents: 250_000,
  maxHistoryBytes: 96 * 1024 * 1024,
  historyCheckpointRetention: 'coverage',
  historyScopeRetention: 'sticky',
  historyBookValuationReuse: true,
});
const json = service.ledgerHistoryJson(input);
const diagnostics = service.historyStats();
```

These are the installed defaults. Larger event inputs use full replay. The byte bound covers the serialized representation of retained selected rows, metadata, valuations and checkpoints; it is not a process-RAM cap. Temporary allocations, object overhead, response caching, SQLite and write validation consume additional memory. A zero history count/event/byte bound disables retained projection while preserving canonical reports.

Direct callers can use `new IncrementalLedgerHistory(options).project(instruments, events, input, engineOptions)`. Its option names are `checkpointStride`, `maxCheckpoints`, `maxEvents`, `maxBytes`, `checkpointRetention`, `scopeRetention` and `bookValuationReuse`. `.stats` returns detached scalar diagnostics; `.clear()` discards retained state.

## Reuse and correctness

Every call still selects and validates the supplied log, checks duplicate identities/correction lineage, validates the catalogue/options, and checks end-of-day flow ordering. Reuse requires exact selected-event-prefix agreement; no probabilistic event hash replaces equality. Corrections invalidate state from the earliest affected date. Price changes invalidate valuations rather than booked tax-lot state.

Private snapshots retain complete accounting state, including FIFO lot-head offsets, lots, settlements, distribution/corporate-action state and contract state. Restoration occurs inside a private query engine. Ordinary append/replay validation remains enabled. Inputs and returned reports cannot mutate committed retained state.

Coverage retention spreads checkpoints through history within bounds. Sticky scope retention preserves the main projection across one-off knowledge-cutoff or portfolio-selection requests; a repeated alternate scope can become retained. Failed queries do not commit intermediate state.

Unchanged full-book valuations at identical marks can serve selected books using detached rows and private contributed-capital/purchased-accrual amounts. Consolidation, returns, attribution and requested XIRR are recomputed. This does not introduce valuation requirements for excluded books; unavailable or changed rows follow replay/valuation.

Retention requires the original instrument registry and supported numeric environment. Custom modules, changed callbacks and opaque inputs fall back to canonical evaluation. The generic guard lives in `core/module-eligibility.ts`, in the platform layer.

Checkpoints are volatile and use Node serialization internally. Reopening a service clears them. Reported serialized bytes are representation sizes, not durable checkpoint-file measurements. The ledger remains in SQLite.

## Evidence and data scope

The frozen admission passed 621 tests with no failures, skips or cancellations. Instrument coverage and injected-fault evidence apply to ten declared scopes, not every accounting treatment. Independent adversarial tests compare literal outcomes and archived pre-change full replay.

Daily fixtures cover equities, funds, a controlled zero-coupon bond and EUR cash. Eight public equity/ETF paths and official FX observations supply marks; trading and corporate actions are synthetic. Opening funding follows planned positions plus a disclosed liquidity buffer. Update stages retain an append-only ledger. Separate mixed-asset/adversarial suites cover all ten modules. See [data provenance](incremental-history-data.md).

`knownAt` filters recorded accounting events; explicit market prices are not automatically versioned by that cutoff. This retrospective public archive is not a point-in-time market feed, reconstructed firm's ledger or custodian reconciliation.

## Reproduction

```sh
npm run build
node dist/src/research/incremental-history-research.js \
  --plan artifacts/incremental-history-20261201/plans/confirmation.json \
  --output artifacts/incremental-reproduction/confirmation
python3 scripts/incremental-history-analysis.py artifacts/incremental-reproduction/confirmation
node dist/src/research/incremental-service-benchmark.js \
  --plan artifacts/incremental-history-20261201/plans/service-confirmation.json \
  --output artifacts/incremental-reproduction/service
python3 scripts/incremental-service-analysis.py artifacts/incremental-reproduction/service
```

Preserve baseline roots, data and evidence files named by the plans. Drivers refuse to overwrite outputs. Source snapshots bind the code measured.

Workers run sequentially in randomized matched blocks. The query timer includes selection, prefix checks, checkpoint bookkeeping/restoration, valuations, returns and JSON. Fixture construction/import and assertions are outside it. Later operations inherit earlier state. Peak RSS includes fixtures, previous operations and intervening checks; it is not one report's incremental allocation.

SQLite measurements separately include validated ingestion, cache hits, repricing, cold/warm correction append, recomputation and service/connection reopening. They include reads/commits and JSON, but exclude HTTP. Reopening within a worker does not reset JIT or OS filesystem caches.

Use per-operation results. Cold builds and old corrections can cost more with retention; event selection still scales with source size. Shared-host variation and generated families limit generalization. Single-pair capacity results are not production limits.

In the final seven-pair SQLite confirmation, repriced and warm corrected reports improved, but warm correction appends and reopened reports regressed; the complete measured service workflow had no established overall gain. Retention is most promising when repeated changed historical reports dominate. For a write-heavy book or infrequent historical reporting, benchmark the same service with `maxHistoryBytes: 0` before selecting a policy. This disables retained historical state and keeps the ordinary serialized-response cache.
