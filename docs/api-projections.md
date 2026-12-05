# Accounting report state reuse

`AccountingService` retains one private accounting projection to avoid replaying the same SQLite history on every changed-price request. Existing JSON report shapes and financial precision are unchanged. SQLite remains the durable source of truth.

```ts
const options = {
  maxProjectionEvents: 500_000,
  retainJournalProjection: true,
};

const service = new AccountingService(store, options);
// The HTTP server accepts the same options as its third argument.
const server = makeServer(store, access, options);
```

The default source-event limit is **65,536**, with journal retention enabled. The research resource comparisons explicitly use **500,000**. A trade can generate several source events; this is not a trade count. Setting `maxProjectionEvents: 0` disables projection reuse while preserving the separately configured serialized-response cache. `maxEntries` defaults to 32 and `maxBytes` to 16 MiB; those limits cover serialized responses and keys, not the accounting projection or validation engine.

The event limit is an eligibility threshold, **not a RAM ceiling**. Lots, disposal history, journal rows and pooled-basis adjustments can have different sizes for the same source count. Measure the workload under the intended heap/CPU settings before increasing it.

With `retainJournalProjection: true`, a detailed projection can serve later requests requiring less detail. A request needing more detail rebuilds once and retains the richer state. With `false`, a journal-bearing request uses temporary state while an existing lean projection can remain available for subsequent reads and updates. Repeated identical JSON requests can still use the response cache. Repeated distinct journal requests pay for replay under the lean policy.

## Correctness rules

- Every read obtains its revision and source data inside a SQLite snapshot. Unknown external changes invalidate state reuse.
- Small service-owned appends update retained state from **committed SQLite rows**, including SQLite's deduplication result. Large batches, backdated rows or failed catch-up fall back to canonical replay.
- Economic dates and knowledge cutoffs remain separate. Portfolio selection follows full-book validation; selecting one portfolio cannot hide an invalid unselected book.
- Corrected histories can be reused for reads at the same revision. Subsequent writes use canonical replay. This also prevents a retry of a superseded event from creating phantom validation cash or holdings.
- Native module methods, registry iterator/`next` identities and the Decimal configuration are checked before skipping replay. The guard inspects descriptors without invoking custom getters. Modified callbacks, custom registry iteration and newly added default modules use the full replay path until explicitly admitted.
- A failed SQL commit cannot publish staged validator state. A failed incremental report application discards that projection and uses canonical replay to obtain the correct result or error.

Projection eligibility is checked after a serialized-response cache miss. The existing response cache is keyed by store revision and request content, not by live module mutations. Install module changes before creating a service, or recreate the service after a change; runtime hot replacement is not an admitted interface.

Cold startup, changed historical cutoffs, corrections and oversized histories still incur replay work. The API uses complete JSON responses and synchronous accounting computation; resource measurements do not imply multiple parallel accounting workers or paginated exports.

The current evidence concerns USD long-only equities and regular fixed-rate bonds, six supported disposal policies, and the executed scenarios. See the [research protocol](../artifacts/api-loop-20261201/PROTOCOL.md), [measurement notes](../artifacts/api-loop-20261201/measurement-notes.md), and [asset expansion process](api-research-and-asset-expansion.md).
