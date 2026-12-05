# API execution optimization

The API uses `AccountingService` to coordinate SQLite source history with local projections. The database remains the source of truth; no cached state changes accounting rules or correction ordering.

## Report reuse

Accounting, holdings and tax-lot responses share a bounded LRU of immutable serialized JSON. The complete query participates in identity: report kind, economic cutoff, recorded-at cutoff, prices, portfolio filter and journal choice. Responses are produced from one SQLite read snapshot. A token combines the durable audit head with SQLite's connection-local and external-write counters; new events, instrument definitions, book policies, external writes and rollback-side local change counters invalidate prior entries.

Defaults are 32 responses and 16 MiB of key-plus-JSON bytes. Oversized responses are returned without retention. This limits retained response payloads, not temporary replay memory or the process's total memory. Cached JSON avoids both replay and repeated JSON serialization; callers never receive a mutable reference to cached accounting state.

An actual HTTP test over 5,020 events, 20 portfolios and 40 instruments measured a warm repeated-request median of 150.24 ms for the baseline and 7.78 ms for the first cache implementation (11 warm samples). Response hashes matched exactly. This is a repeated identical-query result; it is not a cold-query or write-throughput claim. Raw samples are in `artifacts/api-stage1-benchmark.json`.

## Incremental validated writes

An ordinary append batch acquires SQLite's writer lock before observing its revision. If the private validation engine matches that revision, `prepareBatch` validates against copied touched state and a deduplication overlay. The parent engine is unchanged until the source records and audit chain commit successfully. Only then does the service commit its prepared in-memory projection. The revision assigned to that projection is captured inside the SQL transaction, so a subsequent external commit cannot be mistaken for data included in the projection.

A new service, changed instruments/policies, external writer or mismatching revision rebuilds the validation engine from durable history. Backdated events and corrections fall back to the canonical full-history replay resolver. Ordinary monotonically ordered batches do not read or replay all historical events. The underlying engine still retains its event deduplication state and tax-lot state; this is not a constant-memory system.

Audit insertion reuses one transaction-local tail cursor and prepared insert statement instead of looking up and preparing the audit tail for every event. The cursor is discarded on either commit or rollback; source and audit writes remain atomic.

## Verification

`test/api-optimization.test.ts` checks complete response equivalence across all three report kinds, price/cutoff/filter/journal changes, late corrections, specific-lot references, SQL insertion failures after preparation, external writers, service restart, cache eviction, held writer locks, and replay fallbacks. Existing API and store tests remain unchanged. A forced SQL trigger failure verifies that staged cash cannot appear after a failed persistent batch.

The measurements are local research evidence. They do not establish production concurrency, durability under host failure, long-running memory bounds, or a custodian reconciliation result.

## Persistent write measurement

A single end-to-end run submitted 100 batches of 1,000 events through HTTP into SQLite: 49,950 mixed-asset generated trades with funding and settlement events, 100 portfolios and 1,000 instruments. The baseline took **212.03 seconds**; incremental prepared validation plus transaction-local audit insertion took **5.11 seconds** (**41.51×**). Accounting JSON, tax-lot JSON and persisted source-event hashes matched exactly. Last-batch latency fell from 3,547.99 ms to 59.12 ms. These are observations for this workload, not a general throughput guarantee. Full samples are in `artifacts/api-write-baseline.json` and `artifacts/api-write-optimized.json`.

The benchmark script accepts a compiled implementation root and optional workload/output/reference arguments:

```sh
node scripts/benchmark-api-writes.mjs baseline /absolute/baseline/dist --events 20000 --output artifacts/pair-1-baseline.json
node scripts/benchmark-api-writes.mjs optimized /absolute/candidate/dist --events 20000 --output artifacts/pair-1-candidate.json --reference artifacts/pair-1-baseline.json
```

`--events` is the total including 100 funding events and one settlement per trade, so it must be at least 100 and `(events - 100)` must be even. Default workload is 100,000 total events. The reference must match the event count and portfolio/instrument/seed settings. Use explicit `--reference none` to collect a candidate-first randomized trial, then compare its three output hashes with the paired baseline independently. Current worker outputs record compiled-JavaScript and dataset hashes; the first exploratory 100,000-event artifacts predate those extra provenance fields.

Validation projections suppress retained disposal/income/basis history; public tax-lot reports reconstruct the full history separately. Accounting and holdings reports also suppress unreturned retained subledger histories, with exact response equivalence tested against fully retained projections, including pooled books and income.

A subsequent three-pair comparison used 20,000 events per run, alternating fresh-process order. Median total writes were 8.09 seconds for the frozen implementation and 0.88 seconds for the optimized implementation; the inverse median paired elapsed-time ratio was **8.90×**. Every source, accounting, tax-lot, and dataset digest matched within each pair. The smaller workload is separate from the single 100,000-event comparison above; its lower speedup is consistent with the baseline's growing replay cost. Raw results and implementation hashes are in `artifacts/hillclimb/api-paired-comparison.json`. Reproduce with `node scripts/benchmark-api-pairs.mjs` after building both compiled trees.
