# Report and instrument performance experiments

## First stage

The frozen implementation regenerated each bond's contractual coupon calendar for every accrual call. In the frozen 100,000-trade CPU profile, the month-shift function alone used 3.25 seconds of sampled CPU time. The replacement shares up to 256 calendars by issue date, maturity date and frequency. Each calendar retains eight valuation dates with distinct year fractions for both supported day-count conventions. The published `couponDates()` returns a copy, so editing the result cannot change a later portfolio's valuation. [Frozen profile](../artifacts/hillclimb/baseline-profile-summary.json) · [Stage-one sources](../experiments/reports-stage1)

Open-lot reports now obtain each position's market value and accrued interest from the same accounting valuation that checks its price and coupon lifecycle. Holding-day and allocation work are shared within the report. Current quotes, positions, costs and terms are read at each invocation. The original allocation precision and final-lot residual are preserved. The 48-portfolio frozen grader and optimized implementation produced identical complete report digests under all six disposal policies. [Regression tests](../test/report-optimization.test.ts)

As an exploratory measurement, the 9,600-lot varied-quantity workload took 63.7 ms for frozen accounting reports and 14.4 ms after stage one. Open-lot reports took 216.6 ms and 121.4 ms. These were individual five-call medians on the shared machine. The paired system benchmarks provide the stronger estimate for the combined application.

## Second stage

Each experiment changes a single component relative to the first stage. The accounting workload contains 40 portfolios × 30 positions × 8 lots. `varied` changes each sibling lot's quantity and clean cost. `unique` also assigns a distinct long fractional cost to every lot. `fixed-accrual` uses an exact US 30/360 quarter across the bond positions. The bond-only probe performs 20,000 accrual calls over 256 bonds and 127 quantities. Each probe hashes the complete output rows or accrual strings. [Probe](../scripts/report-probe.mjs)

The controller launched fresh Node processes in three alternating-order pairs. Each process ran one warmup followed by five timed invocations. The table shows the median of those three process medians. A positive result on one workload does not establish a gain on the full application. [Per-trial times and SHA-256 digests](../artifacts/hillclimb/report-stage2-pairs.json)

| Change under test | Workload and metric | Stage one (ms) | Variant (ms) | Decision |
|---|---|---:|---:|---|
| Fixed-point cost accumulation | Unique costs, accounting | 21.59 | 10.29 | Retained |
| Fixed-point cost accumulation | Varied costs, accounting | 6.33 | 5.63 | Retained |
| Parsed bond quantity, face and rate cache | 20,000 accruals | 54.03 | 52.79 | Rejected |
| Fixed-point proportional lot allocation | Exact quarterly accruals, open lots | 85.59 | 88.99 | Rejected |
| Fixed-point proportional lot allocation | Varied lots, open lots | 79.58 | 105.62 | Rejected |
| Fixed-point proportional lot allocation | Unique costs, open lots | 103.75 | 100.89 | Rejected |

**Cost accumulation.** A cost with at most 22 integer digits and 18 fractional digits is represented by an integer in units of 10⁻¹⁸. While each running integer coefficient has at most 40 digits, the original 40-significant-digit decimal addition is exact. The first unsupported input or larger subtotal converts the prior exact sum back to Decimal, applies that addition in its original order, and uses Decimal for the rest of the portfolio. The probe preserved every report field, including long fractional values. Nine orderings around the representation boundary are covered in the committed test, along with a separate exploratory comparison of 182 mixed-magnitude orderings. [Retained implementation](../src/reports/reports.ts) · [Tests](../test/report-optimization.test.ts)

**Parsed bond operands.** A private bounded cache reused validated quantities and parsed face/rate values. All 180 exploratory comparisons after changes to face, rate and quantity agreed with the first-stage module. The approximately 2% timing difference was smaller than the observed pair-to-pair variation. The production bond module uses the existing validated-number cache. [Experimental source](../experiments/reports-stage2/parsed-terms/bond.ts)

**Lot allocation.** A bounded-input alternative performed the 18-decimal floor of the proportional allocation using integer division and preserved the complete report digest. Converting the result to the allocation Decimal for residuals and subsequent report fields consumed the expected savings. It was slower on two of the three workloads, including the workload chosen for its terminating accrual inputs. [Experimental source](../experiments/reports-stage2/fixed-allocation/tax-lots.ts)

## Reproduce a comparison

The working directory for these commands is the project root. They prepare the current dependency tree plus the first-stage report and instrument sources in a disposable directory. Build each isolated variant from that common first stage. The generated directories are ES modules and resolve packages through the disposable directory's `node_modules` link.

```bash
probe_root=$(mktemp -d)
mkdir -p "$probe_root/src"
cp -R src/. "$probe_root/src/"
cp experiments/reports-stage1/src/instruments/*.ts "$probe_root/src/instruments/"
cp experiments/reports-stage1/src/reports/*.ts "$probe_root/src/reports/"
cp tsconfig.json package.json "$probe_root/"
ln -s "$PWD/node_modules" "$probe_root/node_modules"
node_modules/.bin/tsc -p "$probe_root/tsconfig.json" --outDir "$probe_root/stage1"
cp experiments/reports-stage2/fixed-basis/reports.ts "$probe_root/src/reports/reports.ts"
node_modules/.bin/tsc -p "$probe_root/tsconfig.json" --outDir "$probe_root/fixed-basis"
node scripts/report-probe.mjs "$probe_root/stage1" unique 5 accounting
node scripts/report-probe.mjs "$probe_root/fixed-basis" unique 5 accounting
```

For the parsed-terms experiment, restore the first-stage files and overlay `experiments/reports-stage2/parsed-terms/bond.ts` on `src/instruments/bond.ts` inside the disposable tree. Use `terms 5` after the output directory in the probe command. For the allocation experiment, restore the first-stage files and overlay `experiments/reports-stage2/fixed-allocation/tax-lots.ts` on `src/reports/tax-lots.ts`. Use `fixed-accrual 5 openLots`, `varied 5 openLots` and `unique 5 openLots`. Alternate process order for successive pairs. The aggregate production benchmark includes additional engine, persistence and API changes.

## Third stage

The first broad matrix exposed a cost in the corrected XIRR implementation. It accumulated every cash flow in Decimal and bisected the full rate interval, including ordinary cases with three distinct dates and a single sign change. The third-stage version validates dates and cash flows, then normalizes distinct-date amounts directly. For chronologically sorted amounts with one sign change, it takes Newton steps in log growth inside the verified bracket. A step outside the bracket returns control to bisection. Streams with multiple sign changes use the prior bisection selection. Same-day offsets use wider decimal netting. For extreme amount ratios, the solver discounts relative log magnitudes so a nonzero cash flow survives normalization. Tests include a $23 residual between opposing 10³⁰⁰ same-day flows and a known two-flow root across 600 orders of magnitude. [Stage-two report snapshot](../experiments/reports-stage2-final) · [Regression tests](../test/report-optimization.test.ts)

Reconciliation previously constructed three 100-digit Decimal accumulators for every portfolio/instrument group. A group containing one lot can pass its clean basis, market value and accrued interest through as exact decimal strings. A second lot triggers ordered addition at the original precision. Values outside the proven direct representation take the original rounding path.

| Third-stage workload | Before (ms) | After (ms) | Speedup |
|---|---:|---:|---:|
| 30 three-date XIRRs | 0.571 | 0.088 | 6.47× |
| Reconcile 9,600 single-lot positions | 60.33 | 20.54 | 2.94× |
| Reconcile 9,600 lots in 400 positions | 16.66 | 12.75 | 1.31× |

Each number is the median of three alternating-order, fresh-process medians. Each process performed four warmups and seven timed samples. XIRR samples averaged 20 batches to resolve sub-millisecond differences. All 30 roots matched the prior stage within the system harness's numerical tolerance. Every reconciliation row matched by SHA-256 digest in both workload shapes. [Measurements](../artifacts/hillclimb/report-stage3-pairs.json) · [Probe](../scripts/numerical-report-probe.mjs)

```sh
node scripts/numerical-report-probe.mjs dist xirr
node scripts/numerical-report-probe.mjs dist wide
node scripts/numerical-report-probe.mjs dist deep
```

## Numerical follow-up

Independent stress tests uncovered two cases after the third stage. A stopping tolerance in rate units could lose significant digits in the representable growth factor near −100%. A same-day netting residual could also disappear when dated coefficients were normalized to doubles, creating an apparent zero at the bracket endpoint. For example, `M − (2M − 1)/x + M/x²` is strictly positive for `M > 0` and `x = 1 + rate > 0`, even if rounding drops the unit from the middle term. The solver now stops bisection relative to `1 + rate` and checks ambiguous endpoint signs against the original amounts using 700-digit arithmetic. Tests cover the legitimate endpoint root after removing that residual and a root near −100% with only 10⁻¹² of gross growth. [Independent stress suite](../test/xirr-stress.test.ts)

For strictly increasing dates and one cash-flow sign change, the common path reuses the last validated date grid and reads every current amount on each invocation. Newton iteration can accept an interior root because the stream has a unique root. A step that fails to converge or approaches a supplied boundary returns control to the bracket checks. A single cache entry retains at most 128 dates. The general solver handles unsorted, duplicate, extreme-range and multiple-sign streams. [Prior report sources](../experiments/reports-stage3-final)

The system-matched probe constructs all three dated cash flows for each of 100 cases inside the timed batch. All six permutations of the three builds were executed, using a fresh process per build. Every process recorded its first batch, warmed up for at least 100 ms, and then measured five windows of at least 120 ms each. The maximum difference among computed roots was 2.99 × 10⁻¹³. Earlier measurements of batches of 30 preconstructed inputs use a different timing boundary.

| Milliseconds per 100 XIRRs | Original frozen implementation | Third stage | Corrected implementation |
|---|---:|---:|---:|
| Median first batch | 4.645 | 5.970 | 1.910 |
| Median sustained batch | 0.36747 | 0.12451 | 0.02428 |

The corrected implementation was 2.43× faster on the first batch and 15.13× faster on sustained batches than the original in this probe. The broader system harness grades the same numerical outputs under the surrounding accounting workload. [All 18 process results](../artifacts/hillclimb/xirr-system-probe.json) · [System-matched probe](../scripts/xirr-system-probe.mjs)
