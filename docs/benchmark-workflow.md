# Import-to-report performance smoke benchmark

This benchmark measures the public HTTP import and report path after correctness qualification. It is a small, reproducible smoke check, not a research-quality Pareto frontier or a capacity guarantee. It uses the original synthetic custody fixture; the portfolios do not represent measured trading volumes of real firms.

Run from the repository root with Node.js 24:

```sh
npm ci
npm test
npm run qualify
npm run benchmark:workflow -- --output artifacts/benchmark/run-001/workflow.json
```

Use a new output path for each run. The default is `artifacts/benchmark/workflow.json`; existing evidence is never overwritten. After a build, the equivalent direct command is:

```sh
node dist/src/benchmark-workflow.js --copies 1,10,50 --output artifacts/benchmark/run-002/workflow.json
```

For a quicker local smoke check, use `--copies 1`. Copies must be integers from 1 to 50. The tool checks the API's 8 MB request bound, runs one profile at a time and removes each temporary SQLite database even when a check fails. It writes a successful artifact only after all profiles pass.

## Workload shapes

| Default profile | Portfolios | Instruments | Purpose |
| --- | ---: | ---: | --- |
| 1 shared copy | 4 | 3 | Small book baseline |
| 10 shared copies | 40 | 3 | More portfolios holding the same instruments |
| 50 shared copies | 200 | 3 | Larger portfolio count with a fixed universe |
| 50 wide copies | 200 | 150 | Same economic activity with a larger instrument universe |

Each copy contains FIFO, LIFO, HIFO and specific-identification books, with equities, a fund and a fixed-coupon bond. The tool runs the shared universe at every requested size, plus a wide universe at the largest requested size. Event, portfolio, lot and settlement/declaration references are prefixed consistently; wide-universe instrument references and valuation keys are prefixed too. Original raw source hashes and row locators remain intact, and the adapter version identifies synthetic replication.

Imports are built solely from the raw fixture adapter. Closing expected values are assertions, never inputs used to create or balance ledger state. At every measured report, each portfolio must finish with cash **29,666.00**, NAV **50,000.50**, and quantities **145 equity shares, 101 fund shares and 100 bond units**. Complete report digests must agree before and after reopen and on every warm request. The JSON artifact records exact event, holding and lot counts, fixture hashes and the source digest.

These endpoint checks complement `npm run qualify`, which compares the full 90-day daily accounting, holdings, lots, income and return history against independent frozen expectations. Endpoint checks alone are not that qualification, and neither command establishes real custodian reconciliation.

## Measurements and interpretation

Each profile uses a fresh Node worker, with both the HTTP client and API server in that worker. The phases are dry-run validation, atomic commit, first report after commit, database/service reopen, one cold report and seven warm reports. The report is `POST /v1/reports/bundle` at March 31, 2025, at the committed ledger revision, with supplied closing prices and `includeJournals: false`. It includes accounting, holdings and tax-lot projections; it does not measure the separate historical-return endpoint.

The JSON artifact contains individual wall-time and CPU measurements, warm min/median/max, response bytes, process peak RSS, Node version, hardware metadata, source revision/digest and raw fixture hashes. Wall time includes serialization, loopback HTTP transfer, server execution and client JSON parsing. CPU includes both client and server. Correctness assertions run outside the phase timers. Peak RSS covers the entire profile process, including imports and fixture construction, and is not a report-only allocation measurement. Host CPU and RAM metadata may exceed container limits.

“Cold” means the first report after reopening SQLite and constructing a new API service. Filesystem pages, the operating-system cache and the process JIT remain warm from earlier work. Seven repeated requests illustrate cache behavior; they are insufficient for reliable tails or confidence intervals. Profiles run in a fixed order, with no CPU/RAM quotas, contention sweep or randomized experimental blocks. Thus the measurements cannot establish a cost frontier, scaling law, production SLA or million-transaction capacity.

For comparative research, preserve fresh correctness receipts, repeat runs in controlled resource configurations, vary transaction density and instrument lifecycles independently of portfolio count, and report uncertainty. Keep the same report contract and expected outcomes across candidates. Record dollar prices separately if converting measured resources into a cloud-cost estimate.

## Recorded clean-export smoke run

The December 5, 2026 Node.js 24.22.3 run passed every endpoint check after the clean-export regression and daily qualification passed. The [full measurements and source fingerprint](qualification/benchmark-smoke.json) retain all samples and the exact methodology. Values below are observed milliseconds and MiB, rounded for display.

| Portfolios | Instruments | Events | Cold wall ms | Warm median wall ms | Warm median CPU ms | Process peak RSS MiB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 | 3 | 68 | 17.74 | 3.45 | 7.95 | 100.6 |
| 40 | 3 | 680 | 53.96 | 12.64 | 13.90 | 142.0 |
| 200 | 3 | 3400 | 311.93 | 56.99 | 63.58 | 308.1 |
| 200 | 150 | 3400 | 231.02 | 53.86 | 67.97 | 309.2 |

The wide-universe result being faster in this one ordered run does not establish that more instruments improve performance. These short runs have no repeated blocks or uncertainty estimates. Peak RSS includes the complete import and reporting process. Use these values as a reproducibility baseline, not a sizing recommendation.
