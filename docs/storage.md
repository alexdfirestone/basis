# Durable source storage and audit evidence

`EventStore` uses SQLite WAL with `synchronous=FULL`, a five-second busy timeout, explicit write transactions and schema version 4. It persists immutable instrument definitions, economic events, book elections and dated market observations; corrections are new records. Historical tax lots, disposal decisions and journals are deterministic projections of these records and the versioned accounting implementation. Those projections are not independently persisted yet.

## Concrete controls

- Atomic append batches: a collision rolls back source and audit writes together.
- Idempotent IDs: semantically identical JSON is accepted without a second record. A changed payload under an existing ID is rejected.
- Recursive canonical JSON retains nested specific-lot selectors and compares object key order consistently; array order is significant.
- A SHA-256 chain records every newly inserted instrument, event, book election and market observation, with payload hash, previous chain hash, entity identity, sequence and persistence timestamp.
- `verifyIntegrity()` checks SQLite integrity, audit chain continuity, payload hashes, source/index field agreement, and missing/extra source rows. Startup verifies the store before returning.
- `eventPage(afterSequence, limit)` reads source history in bounded pages using an append cursor; it is not an economic-date or revision resolver.
- `backup(newPath)` uses SQLite's online backup API and verifies the restored snapshot. It refuses existing destinations and the live source path.
- Schema migrations are versioned; legacy records receive an explicitly labeled audit baseline without rewriting their original payloads.

Storage tests cover nested selection identity, crash/restart-style reopening, atomic rollback, source/index/chain tampering, online backup restoration, and legacy migration.

## Limits of the evidence

A hash chain is tamper-evident only relative to a trusted head hash. A privileged attacker who can rewrite the entire database can recompute a chain, and rollback/deletion of a matching source-and-audit tail requires a previously retained external head to detect. `verifyIntegrity()` returns `headHash` for anchoring, but no external immutable anchor or WORM storage is configured. Application methods are append-only; a privileged SQLite connection can directly mutate the database, as the integrity tests deliberately demonstrate.

A legacy migration proves the contents observed at migration, not the authenticity of earlier history. Backup tests verify restoration, not production recovery-point or recovery-time objectives. There are no measured multi-writer throughput guarantees, replication/failover, tenant isolation, authorization, encrypted backup management, automated retention policies, or disaster-recovery drills. Startup integrity checking and cold/revision-invalidated reconstruction remain O(history). The API reuses a revision-checked in-memory validation projection for ordinary appends and caches bounded report responses. Corrections replay history; the eligible isolated cash-correction path described below limits that replay to the affected portfolio. Backdated events and ineligible corrections retain full replay. Persistent projection checkpoints and chunked integrity checkpoints are future work. See api-optimization.md.

The foundation campaign reduces integrity-check overhead using a streaming audit/source join and the same canonical audit-hash bytes. It still checks the complete chain and source/index agreement; cold verification remains O(history).

A fully validated native book can retain a bounded, in-memory certificate for a single plain USD cash correction. The affected portfolio is replayed canonically only after global identity/reference isolation and exact source/index checks. One-portfolio books, unsupported correction shapes, cross-scope or generated-lot references, changed runtime arithmetic/modules, exceeded bounds and invalidated revisions use canonical fallback. Revision tokens include main/temp schema versions as well as the audit head and SQLite change counters, so a table rotation cannot reuse stale validation state. This is not a durable recovery checkpoint. See the foundation campaign for measured costs and explicit regressions.

This strengthens an accounting research prototype; it does not certify enterprise readiness.

## Immutable pooled-average book election

`appendBookPolicies([{portfolioId, instrumentId, method: 'POOLED_AVERAGE'}])` records an election before any BUY/SELL history for that portfolio and instrument. Funding may precede the election. An identical retry is idempotent even after trading; there is no mutation/deletion API and a later first election is rejected even if the position was fully closed. Instruments must already be registered. Batch validation and persistence are atomic, and policies are included in the same source audit chain, integrity verification, migrations and backups.

`bookPolicies()` returns the recorded elections. The caller must apply them to `AccountingEngine` through `pooledAverageCostBooks`. The policy expresses the research book's clean-cost pooling method; it does not assert eligibility under any tax jurisdiction. Bond purchased accrued interest remains attached to acquisition lineage in the engine.

## Dated market observations

`POST /market-data` appends observations with `id`, `key`, `kind`, `currency`, `convention`, decimal-string `value`, UTC `observedAt`, UTC `recordedAt` and `source`. Optional `evidenceHash` binds an externally retained source file; the application does not independently authenticate the publisher. Security keys must identify a registered instrument and match its local currency and price convention (`PER_UNIT`, `PER_100_FACE`, or signed `TOTAL_USD_PV`). FX keys such as `FX:EUR` use positive `USD_PER_UNIT` quotes. Repo values remain contractual; their current profile does not accept external price marks.

A correction supplies `supersedes`, preserves key, source, observation time and units, and has a later knowledge time. Forked corrections, competing original observations at the same source/key/time, conflicting IDs and malformed indexed text reject atomically. Equivalent timestamp precision and decimal spellings normalize before idempotency checks. The v3→v4 migration preserves every existing audit entry and head hash; observations participate in audit checks and backups.

`POST /market-data/resolve` accepts `asOf`, optional `knownAt`, `keys`, an explicit `maxAgeDays`, and `source`. Source can be one feed name or an exact key-to-source map, for example `{"E":"Exchange","FX:EUR":"ECB"}`. The resolver picks the latest visible observation per key, honoring the correction knowledge cutoff. Age is measured in UTC calendar days. Missing, ambiguous or stale observations reject; there is no automatic source fallback. Returned observation IDs, dates, units and evidence hashes identify the exact values used.

Existing accounting/holdings/tax-lot/bundle routes accept either explicit `prices` or a `marketData` selection containing `source`, `keys` and `maxAgeDays`. Stored-mark mode returns `{report,marketData}`; explicit-price mode retains its original response shape. Quote selection and ledger reporting share one SQLite read snapshot. `POST /reports/ledger-history/market-data` accepts dated checkpoints with a selection for each date and returns `{report,marketData}` for the complete history. A shared `knownAt` applies to accounting events and market observations. Storing marks does not construct valuation curves or certify market-data quality.
