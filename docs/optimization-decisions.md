# Optimization decisions

This session used repeated measured experiments, Astra proposals, and independent review. Component changes were tested against frozen snapshots before the combined system was compared with the original implementation. This is a record of the work actually performed; the optional unattended model connection remains unconfigured.

| Area | Retained change | Evidence / boundary |
|---|---|---|
| Event identity | Compact exact tuples for known event schemas, recursive canonical fallback for extended payloads | Conflicting IDs and nested specific-lot selections retain exact identity semantics. No probabilistic hash substitutes for equality. |
| Numeric validation | Bounded successful-parse caches with detached Decimal values | Mutating a caller's returned Decimal cannot corrupt cached validation. |
| Journals | Validate ordered balanced postings without allocating retained rows when history is disabled | Full-history mode still emits the original journals and disposal records. |
| Lot selection | Preparsed costs and an ephemeral heap/sort hybrid for HIFO/LOFO | Complete lot selection remains deterministic; difficult precision/tie cases fall back to the original comparator. Extra temporary heap memory is a tradeoff. |
| API validation | Prepare changes to touched positions, persist atomically, then publish the staged projection | Backdates, corrections, external revision changes, and startup reconstruct history. Rollback, stale preparation, and external-writer tests protect the boundary. |
| Persistent writes | Reuse transaction-local audit cursor and prepared insert | Source and audit records commit together; the cursor is discarded on commit or rollback. |
| Report responses | Revision-aware bounded immutable serialized cache | Complete query and report kind are included. Snapshot reads and external-writer invalidation are tested. |
| Bond instruments | Bounded shared coupon calendars and accrual fractions | Public calendar arrays are detached; changes to instrument terms remain visible. |
| Accounting reports | Exact bounded fixed-point accumulation with ordered Decimal fallback | The optimization must preserve the established 40-significant-digit arithmetic semantics. |
| Lot reports | Reuse the accounting valuation, holding-date parsing and repeated allocations | Lifecycle gates and final-lot residual allocation remain in force. |
| Reconciliation | Avoid intermediate Decimal accumulators for provably exact single-lot groups | Independent precision-boundary and cancellation cases matched the earlier implementation exactly. |
| Pooled books | Stateless canonical decimal-to-BigInt parser | Existing rational half-even allocation is unchanged; unusual spellings retain original validation and errors. |
| XIRR | Fast conventional-flow interior solve, general bracketed fallback, cancellation-aware signs | Independent tests found and fixed near-minus-one convergence and false endpoint roots. Same-date netting preserves residuals across the finite-double range. |

Rejected alternatives included hashed event fingerprints that still incurred canonicalization cost, heap-only full liquidations, naive high-precision lot comparisons, cached parsed bond operands without a convincing benefit, fixed-point proportional lot allocation that was slower, and an extra pooled-number cache with inconsistent gains. Rejected variants and raw observations remain under `experiments/` and `artifacts/hillclimb/`.

The first expanded system run flagged short-duration report regressions. That failed result is retained as `artifacts/hillclimb/final-system-comparison.json`; its filename predates the later follow-up and does not mean it passed. The measurement protocol was then versioned: a discarded frozen-baseline calibration chooses common report batch counts, first calls are reported separately, and warmed timings retain raw batch durations. Both versions perform identical work. The permitted relative regression threshold and correctness requirements were not relaxed.

See [system methodology](system-research.md), [report experiments](report-optimization.md), and [API experiments](api-optimization.md). Public holdings inform the generated workload; trades, prices and portfolio activity are synthetic. All speedups apply to the recorded workloads and runtime, and do not establish production concurrency or tail-latency guarantees.
