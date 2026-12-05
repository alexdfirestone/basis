# Basis

Basis is a TypeScript portfolio-accounting engine with tax-lot records, an append-only event store, HTTP reports and reproducible accounting checks. SQLite keeps the first deployment small; instrument accounting and report calculations live in ordinary TypeScript modules.

The initial qualified import workflow covers 90 days of equities, a fund and a fixed-coupon bond under FIFO, LIFO, HIFO and specific identification. It imports opening cash and lots, persists subsequent activity, produces daily reports and compares them with independent expected results. Broader instrument modules are present, with their supported conventions documented separately.

This is a research-stage project. A passing fixture establishes agreement for its stated conventions and cases. It does not establish complete asset-class support, external custodian reconciliation, regulatory compliance or production readiness.

## Start here

- [Architecture and repository guide](docs/index.md)
- [Import-to-report API walkthrough](docs/import-workflow.md)
- [Contributor setup](CONTRIBUTING.md)
- [Agent handoff](AGENTS.md) and [current work map](docs/handoff.md)
- [Release scope and evidence](docs/release-readiness.md)
- [Reproducible workflow benchmark](docs/benchmark-workflow.md)
- [Data provenance and redistribution boundary](data/LICENSE.md)

## Quick start

Use Node.js 24 and npm. The build and public qualification run in Node. Python 3 is optional for the separate reference-fixture arithmetic check and selected research tools. Run commands from the repository root.

```sh
npm ci
npm test
npm run qualify
```

Both commands build the current source first. `npm test` runs the portable regression suite. `npm run qualify` exercises the import-to-report workflow using the frozen synthetic reference book. Read its generated result before treating the workflow as qualified; archived research results belong to the versions that produced them. Use `npm run build` or `npm run check` separately for a build or a type-only check.

Start the local service:

```sh
npm start
curl http://127.0.0.1:3000/health
```

The default database is `artifacts/portfolio.sqlite` and the default port is `3000`. Set `PORTFOLIO_DB` and `PORT` to change them. The service binds to localhost. Set `PORTFOLIO_READ_TOKEN` and `PORTFOLIO_WRITE_TOKEN` to enable its bearer-token checks. This local access control is not a complete multi-tenant deployment boundary; see [Security](SECURITY.md).

## Accounting model

Source events carry economic dates and recorded timestamps. Corrections supersede prior events, retaining history for as-of and known-at queries. Opening custody state has its own treatment; it must not be represented as a performance deposit or fictional purchase history.

Trades, settlements and income entitlements are separate operations. Lot elections determine relieved basis and realized gains. Daily reporting combines ledger state with explicit valuation inputs. Decimal values cross the HTTP boundary as strings; quantity units, currency, rounding and cash-flow timing are part of the contract.

The import workflow validates a source packet before an atomic, idempotent commit. Reconciliation compares a report at a pinned durable ledger revision with independently supplied observations. A passing comparison covers the submitted fields and declared tolerances; supplied prices or accrued values must not be described as independently calculated results.

## Project layout

| Path | Responsibility |
|---|---|
| `src/core/` | Event replay, journals, lots and instrument lifecycles |
| `src/instruments/` | Typed instrument definitions and accounting modules |
| `src/api/` | HTTP schemas, SQLite storage and service boundaries |
| `src/reports/` | Holdings, tax lots, accounting and historical performance |
| `src/validation/` | Scenario comparison and qualification tools |
| `src/research/` | Candidate evaluation and measured optimization |
| `test/` | Portable regression tests |
| `test/fixtures/synthetic-custody-v1/` | Frozen synthetic inputs, expected outputs and independent reference checks |
| `docs/` | Current contracts plus explicitly historical research notes |
| `scripts/` | Build, testing and release utilities |
| `artifacts/` | Generated reports, databases and receipts; excluded from source control |

## Validation and performance

A clean export of the staged release passed **1,113 portable tests with no failures or skips** on December 5, 2026. The HTTP/SQLite workflow passed **40,910 comparisons** before and after database reopen, plus **11 operational controls** covering validation isolation, rollback, retry/conflict handling, corrections and pinned reports. See [the recorded qualification evidence](docs/qualification/latest.json). The separate reference checker passed 12,171 arithmetic assertions. These results describe the source digest recorded in that receipt; execute the checks again for a changed revision.

The synthetic reference book is generated independently of the production engine. It includes 360 daily portfolio observations, 1,080 holding rows, 1,934 lot rows and 14 disposal allocations. Its separate reference checker uses manually derived allocations and exact return linking. The engine qualification must consume raw inputs and compare actual reports with these frozen answers; it must never derive expected answers from the engine being tested.

Performance work follows correctness checks. Report cold and warm latency separately, along with CPU time, peak RAM, workload shape, runtime version and source revision. Keep synthetic transaction scale distinct from externally observed portfolio data. See [the validation process](docs/asset-validation-process.md) and [workload design](docs/workload-design.md).

## Scope, data and license

The source code is distributed under the [MIT license](LICENSE). Third-party financial data, downloaded documents and external research packets have separate provenance and licensing considerations. The public default workflow uses the self-contained synthetic book. A local research workspace may contain additional excluded data; public access to a source is not a redistribution license. See the [research-test boundary](docs/public-test-boundary.json) for tests kept outside the portable release.

Contributions should name the accounting convention, add independent expected results, preserve existing reference evidence and include a reproducible validation command. See [CONTRIBUTING.md](CONTRIBUTING.md).
