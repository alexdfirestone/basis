# Contracts, invariants and research boundaries

The accounting platform owns event identity, bitemporal replay, portfolios, acquisition lots and disposal/pooling policies, balanced journals, and consolidation. TypeScript instrument modules own validation, clean principal, clean valuation, and accrued interest. Shared performance methods own timing and weighting: portfolio returns must not be added like market values.

## Reconciliation

For the core long-only USD cash-security book:

```
NAV = cash + receivables - payables + clean market value + current accrued interest
NAV = contributed capital + realized P&L + received/sold earned income - fees
      + unrealized clean P&L + current accrued interest - remaining purchased accrual
```

The benchmark verifies this identity and lot quantities independently of report execution. Unit fixtures supply hand-calculated expected accounting values; Astra differential checks ensure a candidate does not change reference behavior. Differential equality does not prove the reference economically complete. The benchmark grader is protected from candidates but source-visible, not a truly secret held-out certification suite.

## Persistence

SQLite WAL stores immutable instruments and events. Corrections append a new event with `supersedes`; replay resolves revisions visible at `knownAt` and orders them by economic date. Ordinary API append batches stage changes to touched portfolios and positions against a revision-checked in-memory validation projection. A write transaction locks the durable revision, validates the complete batch, and commits source records and audit evidence before publishing the staged projection. Failed writes leave that projection unchanged. Eligible single USD cash corrections can replay only an isolated affected portfolio using a bounded certificate tied to a fully validated revision. Other corrections, backdated events, external writes, and startup use full reconstruction. Projection checkpoints are not persisted yet; cold recovery remains O(history). See [storage](storage.md) for certificate eligibility and [API optimization](api-optimization.md) for transaction, rollback, and invalidation tests.

Report queries read a consistent database snapshot. A bounded cache retains immutable serialized responses keyed by the complete request, report kind, and durable revision. Cold queries reconstruct history; repeated identical queries reuse the response. Accounting and holdings queries omit disposal-history retention during reconstruction, while tax-lot reports retain it. Cache hits do not bypass revision checks.

The streaming benchmark bypasses persistence and keeps open lots and deduplication fingerprints in memory. By default it does not retain journal/disposal rows; `--retain-history` includes both and runs lot-report reconciliation. Every event still validates balanced postings; disabling retention avoids allocating journal rows. Dedup state is O(events); a streaming generator does not make the accounting engine constant-memory.

## Current scope and explicit boundaries

The current instrument and lifecycle scope is in [asset expansion](asset-expansion.md) and [foundation accounting](foundation-accounting.md). Foreign cash/spot, several derivatives, repos, stock corporate actions, discount accretion and redemption are implemented within their declared boundaries. Fixed-rate bond redemption and explicit whole-position equity cash tenders are also supported.

The [foreign cash-security profile](global-securities.md) covers six security denominations in a USD-base book, with local and base lot accounting, dated translation of unsettled obligations and realized FX on settlement.

Remaining limits include short cash securities, configurable reporting bases, tax withholding and filings, impairment/defaults, business calendars and settlement-failure workflows. Regular fixed-rate bond stubs and settlement across a future coupon boundary remain unsupported. Missing required coupons and unresolved matured holdings fail closed. Prices, fixings and cash-equity dividends remain explicit supplied inputs; the platform does not infer every issuer entitlement or construct derivative valuation curves.

API prices are supplied by the caller with the requested report date; price-source history and timestamp validation are not yet stored. Intraday event ordering is the retained event sequence within economic date; there is no exchange timestamp field. Advanced performance calculators require complete caller-supplied inputs and documented cash-flow timing.

USD ledger postings use up to 18 fractional decimal places and half-even rounding. Internal arithmetic uses 160 significant digits. Valid scalar inputs, derived postings, and accumulated account balances have absolute value below `1e30`; a held instrument quantity is nonnegative and below `1e30`. Events that would exceed these bounds reject before the mutation boundary. Display/report valuations may be wider than ledger postings and retain decimal precision; they are not formatted to cents. Foreign cash-security invoices use the currency-specific scales documented in the foreign cash-security profile.

## Research trust boundary

The candidate archive retains valid speed/memory tradeoffs. Stable Boltzmann weights favor promising parents without eliminating exploration. A candidate cannot earn a performance score by failing correctness. Repeated paired trials capture timing variability; medians are not production tail-latency guarantees.

Node permission controls restrict filesystem writes and subprocess spawning, with bounded heap, time and output plus a scrubbed environment. They do not block all networking. Unreviewed execution therefore fails closed on this host. Generated code must not be treated as safely sandboxed merely because it is in a child process.
