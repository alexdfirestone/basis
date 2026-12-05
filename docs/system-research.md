# Whole-system before/after research

This harness compares a frozen compiled baseline with an independently compiled candidate across accounting and reporting. It supplements instrument-module research and independent accounting tests. The frozen baseline is an equivalence oracle, not proof that every baseline behavior is correct.

## Build separately

Do not overwrite either compiled tree while an experiment is running. For example, from the repository root:

```sh
npx tsc -p experiments/baseline-20261129 --outDir experiments/baseline-20261129/dist
npx tsc --outDir experiments/current-build
node experiments/current-build/src/research/system-experiment.js \
  --baseline experiments/baseline-20261129/dist/src \
  --current experiments/current-build/src \
  --profiles dense,wide,history,methods \
  --repeats 5 --samples 5 --analytics-cases 100 \
  --batch-target-ms 50 --methods-transactions 3000 \
  --timeout-ms 120000 --max-runtime-ms 1800000 \
  --regression-limit 1.2 \
  --output artifacts/system-comparison.json
```

TypeScript resolves `--outDir` from the shell working directory; the explicit paths above keep the builds separate. Never compile the baseline over the main application build.

The CLI returns exit code 1 for failed/incomplete correctness experiments, code 2 for an assessable relative-performance regression, and code 0 for a passing or explicitly non-assessable functional smoke. Fewer than three paired repetitions cannot pass the performance gate.

Run performance experiments alone on the cloud computer. The controller launches fresh processes sequentially, with seeded randomized baseline/candidate ordering within each pair. Other development builds or benchmarks can distort results even when they do not change source hashes. The managed shell may require network permission for Node child-process IPC; this is a host execution constraint, not permission for candidate network activity.

## Workloads

| Profile | Trades | Portfolios | Instruments | Methods | Purpose |
|---|---:|---:|---:|---|---|
| dense | 40,000 | 2 | 10 | FIFO, HIFO | Concentrated repeated trading, growing lot inventories, disposal work |
| wide | 15,000 | 250 | 2,000 | FIFO | Broad sparse portfolio/instrument coverage; predominantly purchases |
| history | 8,000 | 10 | 100 | FIFO | Retained journals and lot disposal history |
| methods | 1,500 | 4 | 12 | FIFO, LIFO, HIFO, LOFO, SPECIFIC, POOLED_AVERAGE | Complete accounting-method compatibility matrix |
| reports | 100,000 | 1,000 | 100,000 | FIFO | Optional large report workload with exactly 100,000 distinct initial positions at scale 1 |

`reports` is optional and excluded from the default profile list. Its initial trades each touch a different instrument, so it is an all-buy setup rather than a turnover benchmark. It still records setup accounting time, separately from report timings. `--scale` multiplies transaction counts only; portfolio and instrument counts remain unchanged. `--methods-transactions 3000` overrides the method profile's trade count after scaling; this avoids subsecond accounting samples when other profiles use `--scale .5`. Use `--scale .01 --repeats 1 --samples 2 --analytics-cases 3 --batch-target-ms 1` for functional smoke, not performance conclusions.

The same **frozen baseline generator** supplies both variants, using an explicit seed file. Dataset and seed hashes must match. Thus changing a candidate generator cannot accidentally give the candidate an easier workload. Trade counts are distinct from settlement/funding event counts. Every result records actual BUY/SELL counts and retained portfolio, position, open/stored lot, journal, disposal, income, basis-adjustment and event-fingerprint counts.

The generator uses synthetic trades/prices calibrated with a real public holdings seed. These are not real institutional trade histories or estimates of actual firm trading volumes. A 35% conditional sale probability is not a 35% realized turnover rate; holdings availability and workload dimensions affect the observed mix.

## Measurement boundaries

- Generation materializes a dataset before accounting; generation time and engine-construction time are separate.
- Accounting measures applying events, plus explicit selection construction/hashing for SPECIFIC. It excludes report generation and report-result hashing.
- Report families include accounting, consolidation, open tax lots, lot reconciliation, disposals, income, basis adjustments, TWR, XIRR, Brinson-Fachler attribution and bond analytics.
- Protocol v2 records the first observed call separately from warmed measurements. A discarded frozen-baseline calibration chooses a fixed common call count for each family: `ceil(target milliseconds / calibrated warm-call milliseconds)`, bounded to 1–1024. Both variants use exactly those counts, including a common untimed warm-up batch. Measured samples are complete batch durations divided by the count. The default target is 50ms; calibration/caps/estimated durations and actual raw durations remain in the manifest, including the number of batches below target. The target is a noise-reduction goal, not a gate and not a guarantee. Faster candidate batches can be shorter.
- `reports.*` and `reportsWarm.*` now refer to warmed per-call batch medians. `reportsFirst.*` remains the separate first observed call; `reportsMax.*` is the largest normalized warmed batch sample. Cold calls never enter the warm median. The first observed family call is not a guarantee of a cold OS cache or cold shared instrument cache: earlier report families may initialize shared code/caches.
- TWR/XIRR/attribution/bond analytics measure valid standalone kernels over deterministic synthetic analytic inputs. They do not pretend to reconstruct a complete portfolio performance history from the transaction generator.
- Income/basis-adjustment report rows may be empty. Row counts reveal this; lifecycle behavior is covered by separate independent accounting tests.
- Peak RSS includes materialized inputs, accounting state, report arrays and digest construction. The configured V8 heap limit is not a hard total-RSS limit.

## Correctness admission and regression policy

Each pair compares canonical SHA-256 digests of accounting state, journal/disposal/income/basis history, accounting reports, tax-lot reports, reconciliation, and exact decimal TWR output. Zero-quantity lot tombstones and private caches are omitted from the semantic state digest; retained counts still reveal their memory representation. SPECIFIC lot instructions have a separate digest. Input hashes and batch plans must match before output comparisons are accepted. The first report result, warm-up batch's final result, and every measured batch's final result must have identical hashes within each worker. Hashing runs outside timing; intermediate batch results are not individually hashed. This is reviewed deterministic code, not an adversarial execution grader.

XIRR, attribution and bond analytic doubles are compared numerically, using `absolute 1e-10 + relative 1e-9` tolerance. All analytic results must be finite. Quantities must reconcile to open lots, generated trades must settle, and tax-lot reports must reconcile. Reports must remain deterministic across their within-process repetitions.

Protocol v2's default gate covers accounting ingestion and every measured economic report family: accounting, consolidation, open tax lots, reconciliation, disposal/income/basis histories, TWR, XIRR, attribution and bond analytics. A history getter is skipped only when both sides return zero retained rows for every pair; its measurements and explicit skip reason remain visible. Nonempty history reports are gated. Configure the list with `--gate-metrics`; available report keys include `reportsFirst.*` and `reportsWarm.*`. For each profile/method/metric, the controller records every paired candidate/reference ratio. A regression requires at least three pairs, a median ratio above the permitted relative limit, and at least two-thirds of pairs above that limit. Five pairs are recommended for final comparisons. This reduces one-off noise but is **not** a statistical confidence interval. No absolute machine-specific throughput threshold is used. The permitted relative regression is unchanged by batching.

Source/seed snapshots are verified after every pair. Any change invalidates the experiment. Manifests include source-file hashes, the frozen calibration source hash and full calibration results, host information, options, every raw worker result, exact differences, metric ratios, and failed/budget-exhausted status. Calibration timings never enter paired comparisons. Pair checkpoints and worker configs are retained beside the manifest. Only complete, equivalent experiments can pass correctness or performance gates.

## Bounded candidate sequence

```sh
node experiments/current-build/src/research/system-experiment.js \
  --baseline experiments/baseline-20261129/dist/src \
  --variants experiments/candidate-a/src,experiments/candidate-b/src \
  --profiles dense,wide,history,methods --repeats 3 \
  --max-runtime-ms 1800000 --minimum-improvement .03 \
  --output artifacts/system-sequence.json
```

The sequence evaluates already-built, reviewed proposals within one wall-time budget, keeps the immutable accounting baseline, logs each decision, and records an incumbent winner. A candidate must pass correctness and all configured regression gates, then improve the geometric mean of gated paired ratios by the configured fraction over the incumbent. Baseline starts at ratio 1. No source is automatically promoted or deployed. This is a bounded selection loop over supplied implementations; it does not fabricate Astra model calls or model-generated lineage. Astra can generate the next implementation using the recorded evidence through the existing research proposal workflow.

The launcher executes reviewed code with no inherited secrets and bounded process time/heap/output. It is not a hostile-code sandbox. Unreviewed model-generated execution remains blocked by the separate research controller until an appropriate OS isolation boundary is available.

## Verified functional smoke

`artifacts/system-smoke.json` records the original protocol-v1 small functional run: dense FIFO/HIFO and all six accounting methods matched the frozen baseline, including exact report/history digests and tolerant numerical analytics. It intentionally uses only one pair and marks performance **not assessable**. Its timings must not be quoted as performance improvement evidence. Existing v1 comparison artifacts, including failures, remain unchanged; protocol-v2 results are new experiments and must not be spliced into their samples.
