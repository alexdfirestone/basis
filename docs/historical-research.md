# Historical accounting research

The [campaign results](../artifacts/historical-research-20261201/RESULTS.md) distinguish exploratory screens, held-out confirmation, resource tradeoffs, capacity probes and a separate SQLite service experiment. Raw workers, source archives, plans, paired statistics and figures remain in that directory.

## Accounting and data

`ledgerHistory` derives NAV, external flows, TWR and linked accounting P&L contributions from selected accounting events and dated prices. Its product restrictions and end-of-day flow convention remain those in [the accounting scope](asset-expansion.md). This is accounting attribution, not benchmark-relative allocation/selection attribution.

The workload oracle uses independent integer-cent equations and rational returns, without production valuation or lot-selection arithmetic. Workloads cover ten instrument modules plus FX cash/spot, settlements, distributions, collateral, corrections and five disposal methods. Separate literal tests cover pooled-average books and purchased coupon interest. Validation checks complete remaining lot identities, quantities and basis, closed contracts, released collateral and pending settlements.

Axes include events, portfolios, instrument breadth, turnover, equity lot depth, corrections and horizon. Heterogeneous mode mixes four deterministic profiles with 2/8/16/32 equity lots, different turnover and FIFO/LIFO/HIFO/LOFO elections. Actual counts, profile assignments and financial-kernel hashes are recorded.

Public MSFT closes and official EUR/USD observations from 2022–2025 supply equity and FX marks. Trades, distributions, contract terms, derivative marks and interest-rate examples remain synthetic. Downloaded issuer dividends and Treasury yields are retained inputs, not silently substituted for synthetic terms. See [source provenance](historical-research-data.md).

Histories use 31-day lifecycle windows with opening, mid-window and closing marks. These controlled experiments are not a reconstructed firm's ledger, full daily production workload or custodial reconciliation. The fixed-rate bond witness has zero coupon; other instruments exercise accrual. Latest-prior prices use documented rounding without a separate stale-price limit.

## Replay change

Correction-free selection retains exact duplicate checks, detached event terms, cutoffs and stable date/declaration order while avoiding unused revision-graph allocations and unnecessary sorting. Corrections and malformed lot references keep the canonical resolver.

A query-private cursor consumes only events it selected itself. It avoids a second event-identity archive inside that query. Ordinary append, replay and prepared-batch duplicate checks remain enabled. The cursor exposes state and monotone advancement, not an engine or public skip-validation flag. Economic, posting, price, maturity and return-reconciliation checks remain active.

The declaration-map, correction-lineage and basis-cache alternatives remain experimental. Boltzmann parent selection guides exploration; it does not automatically promote an implementation.

## Reproduction

Build once and use fresh output directories; drivers refuse to overwrite evidence:

```sh
npm run build
node dist/src/research/historical-research.js \
  --plan artifacts/historical-research-20261201/plans/confirmation.json \
  --output artifacts/historical-reproduction/confirmation
python3 scripts/historical-research-analysis.py artifacts/historical-reproduction/confirmation
node dist/src/research/historical-service-benchmark.js \
  --plan artifacts/historical-research-20261201/plans/service.json \
  --output artifacts/historical-reproduction/service
```

The `benchmark:history` and `benchmark:history-service` npm scripts also build before running their drivers. Preserve the baseline module root and input files named by each plan. Phase source snapshots contain their measured compiled dependencies.

## Measurement boundaries

The primary clock includes selection, replay, checkpoint valuations, attribution and JSON serialization. Generation, input hashing and module import precede it; independent checks and output hashing follow it. Worker peak RSS includes inputs and generation. CPU affinity is not a reservation, and V8 old-space is not an RSS limit.

Fresh workers run sequentially in randomized matched order. Confirmation uses held-out seeds/horizons and at least seven pairs. Ratios and bootstrap intervals are conditional on these workloads and shared host; intervals are unadjusted for multiple comparisons. Only identical inputs share a resource frontier. Single-sample capacity probes preserve failure stages and do not provide confirmatory speed evidence.

The service companion includes validated durable SQLite ingestion, uncached queries after reopening, verified cache hits, a terminal-flow correction, recomputation and persistence checks. Connection and service recreation happen inside the same fresh worker; they clear the response cache but do not reset JIT/module state or evict OS filesystem caches. It excludes HTTP transport and reports cumulative worker memory, so its timings cannot be pooled with the in-memory frontier.
