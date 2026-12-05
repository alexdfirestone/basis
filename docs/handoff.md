# Developer and agent handoff

## Goal

Maintain and extend the qualified opening-import-to-report workflow through the public API. Keep the project small enough to run locally with Node.js and SQLite, while retaining exact accounting semantics and evidence for changes.

## Current checkpoint

The December 5, 2026 clean export of the staged release passed 1,113 portable tests without failures or skips. The 90-day synthetic HTTP/SQLite qualification passed 40,910 comparisons, reproducing all included daily, holding, lot and disposal observations before and after database reopen. Eleven operational controls and 12,171 separate reference-arithmetic assertions also passed. Read [the evidence receipt](qualification/latest.json) for exact normalization and scope; this is not an external custodian reconciliation or a universal asset-class certificate.

The core opening import, beginning-of-day flow support, validate/commit endpoints, revision-pinned reports and submitted-field reconciliation are implemented. The separate documented cash-only API walkthrough has also been executed successfully. Publication, remote CI and measurements for a changed revision must be checked separately.

## Start a session

1. Read root `AGENTS.md`, `README.md` and `docs/release-readiness.md`.
2. Inspect the working tree and preserve existing edits. Identify which source revision and fixture hashes any prior result describes.
3. Read the affected schemas, implementation and tests. Agree file ownership before parallel edits to shared contracts.
4. Run the smallest relevant check, then the affected integration qualification. Record results and limits in a new artifact directory.

## Work map

| Area | Entry points | Important invariants |
|---|---|---|
| Opening state and ledger | `src/core/engine.ts`, `src/core/types.ts` | Opening equity is not capital flow; dates and lot basis survive replay. |
| Instrument accounting | `src/instruments/`, instrument lifecycle files in `src/core/` | Terms and unsupported conventions are explicit. |
| Import and API | `src/api/schemas.ts`, `src/api/server.ts`, `src/api/service.ts` | Dry-run does not commit; write validation is transactional; retries are deterministic. |
| Persistence | `src/api/store.ts` | Audit head and import receipts are durable across reopen. |
| Reports and historical performance | `src/reports/` | Ledger revision, valuation inputs and flow timing are explicit; caches preserve results. |
| Workflow qualification | `src/validation/import-workflow.ts`, `test/import-workflow.test.ts` | Raw input adapter never reads expected closing values to create ledger entries. |
| Independent reference book | `test/fixtures/synthetic-custody-v1/` | Frozen synthetic expectations remain separate from implementation. |

## Evidence ladder

The fixture's independent arithmetic checks establish its internal answers. Engine unit tests establish behavior for their cases. API qualification establishes the tested import, persistence and reporting path. Custodian reconciliation additionally requires actual independent account observations. None of these levels should be substituted for another in documentation.

The first public workflow book covers USD, long positions, integer quantities, equity/fund activity and one fixed-coupon bond. It does not cover all tax rules, FX, withholding, default, complex derivatives or every asset-class lifecycle. Broader existing modules have separate admission histories; they require their own current qualification when changed.

## Next useful work

- Extend the independent corpus with reviewed edge cases and held-out seeds.
- Extend correction, partial-failure and replay/reopen coverage beyond the operational cases already recorded.
- Use the [workflow benchmark](benchmark-workflow.md) for cold/warm report, CPU and RAM measurements; extend controlled workload shapes and repetition after correctness passes.
- Resolve real-book basis/accrual policies and obtain complete authorized daily custodian exports for external comparison.
- Build a small operator interface only after the import/report contract is stable.

## Handoff format

Leave a concise note containing the changed paths, behavior, validation commands and outcomes, result location, current limitations and next action. State whether work was only designed, implemented, tested locally or externally reconciled. Do not leave a successful-looking receipt for a failed or incomplete run.
