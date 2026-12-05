# Replacing an implementation and researching counterexamples

The scenario contract is defined by inputs and independently calculated outcomes. A new implementation can satisfy it without using this project's engine, lot storage, instrument modules, or reports. The current implementation is one adapter under test.

`src/validation/scenario-oracle.ts` imports no production accounting, lot, instrument, money, or report functions. It computes ledger entries and invoices with integer/rational arithmetic and computes unrounded valuations/returns with its own 256-digit decimal context. Hand-calculated examples anchor its accounting conventions. Its generated expected outcomes are saved before the candidate runs.

## What a corpus contains

Every JSON corpus contains `input`, `expected`, `inputHash`, `expectedHash`, `oracleVersion`, and the corpus format version. Input includes immutable instrument terms, ordered events, lot policy, seed, scenario features, and multiple dated checkpoints with prices and external cash flows. Each checkpoint specifies how many events have occurred; pending and settled trades therefore have distinct expected outcomes.

Expected outcomes include:

- Per-portfolio and consolidated accounting, cash, pending settlements, cost, income, fees, realized/unrealized P&L, and NAV.
- Holdings quantities, lot counts, clean/dirty marks, accruals, basis, income, and realized P&L.
- Open-lot original/remaining quantities, costs, purchased interest, fees, marks, holding periods, and income.
- Per-lot disposal proceeds/costs/fees/realized P&L and purchased-interest recovery, income allocations, and pooled-basis adjustments.
- Cumulative double-entry journal debits and credits for every portfolio/account.
- Time-weighted performance derived from actual checkpoint NAVs and period-end external flows, including consolidation. The independent oracle reconciles flow annotations to the supplied deposit/withdrawal events.

The comparator checks the declared projections field by field. It permits different row ordering and equivalent decimal spellings. Missing, extra, duplicated, or misidentified rows and fields fail even when totals still reconcile. Ledger values and quantities must agree exactly. Only explicitly listed unrounded report fields permit `abs(actual - expected) <= max(1, abs(expected)) * 1e-130`; TWR uses the same formula with `1e-28`. This does not permit a one-quantum (`1e-18`) discrepancy in cash, basis, quantity, fee, journal or other ledger fields.

## Running research rounds

```sh
# Default: all three book scopes and six lot policies; a fresh recorded random seed.
npm run research:validation

# Explicit reproducible exploration; 180 new cases plus two worker repeats.
npm run research:validation -- --rounds 2 --cases 5 --seed 78193 --max-cases 180 --output artifacts/scenario-validation/exploration

# Replay an earlier corpus unchanged, then add 36 new scenarios.
npm run research:validation -- --replay artifacts/scenario-validation/exploration --rounds 1 --cases 2 --seed 99187 --max-cases 216 --output artifacts/scenario-validation/replay-and-extend

# Recheck saved expected outcomes without generating new cases.
npm run research:validation -- --rounds 0 --replay artifacts/scenario-validation/exploration --max-cases 180 --output artifacts/scenario-validation/replay-only
```

`--cases` is the number of seed cases per round, each run across equity-only, bond-only, and mixed books and all six lot policies. `--max-cases` limits planned fresh plus replay corpus cases; one additional worker repeat per fresh round is counted separately. `--budget-ms` bounds the entire campaign and `--timeout-ms` each worker. Input/output, heap, and evidence-size ceilings prevent an unbounded run. Every output directory is new; evidence is not overwritten. Replay accepts a saved run, its `corpus` directory, or one hashed corpus JSON file.

The generator varies unequal fractional lot quantities, prices, fees, face values, rates, day-count conventions, optional purchase/sale rounds, early disposals, and sale-method overrides. It exercises two portfolios, income, partial and complete disposals, reinvestment, price shocks, external flows, pending/settled positions, and reopening a liquidated book. These are many different inputs and some different event topologies within a bounded scenario family, not arbitrary sequences of every financial event.

Each round regenerates a seed to check the generator and repeats a candidate evaluation in a fresh worker to check output determinism. The runner writes every corpus and records comparisons, features, row counts, sources, adapter identity, timing, memory, and failures in `scenario-report.json`. `counterexamples/` preserves full expected and observed outputs with failure paths. Crashes/timeouts are failures of evidence, not valid economic rejections. Runtime and memory are eligible for interpretation only when the entire campaign passes; these small-case timings are diagnostic, not institutional throughput measurements.

## Trying a fresh implementation

Implement the JSON-only `ScenarioAdapter` interface in `src/validation/scenario-contract.ts`:

```ts
interface ScenarioAdapter {
  name: string;
  evaluate(input: ScenarioInput): ScenarioOutcome | Promise<ScenarioOutcome>;
}
```

Export the adapter as the default export of a compiled JavaScript module. Its evaluator receives only `ScenarioInput`. It must reconstruct the book and return the declared outcomes at each checkpoint and the performance report. It may use entirely different accounting data structures or storage. It must not read or derive results from the expected corpus outputs.

```sh
npm run research:validation -- --adapter /absolute/path/to/rewrite-adapter.js --reviewed --rounds 0 --replay artifacts/scenario-validation/exploration --max-cases 180 --output artifacts/scenario-validation/rewrite-evaluation
```

The adapter runs in a fresh resource-bounded process with input-only stdin, a temporary working directory, and a scrubbed environment. This is isolation for reproducibility, not a hostile-code sandbox: reviewed adapters can still access the filesystem. `--reviewed` is the operator's code-trust assertion. The candidate entry file is hashed; external adapter dependencies are not fully fingerprinted and must be frozen separately before a strong implementation comparison. The bundled adapter's implementation dependencies are included in the project fingerprints.

For an instrument-only rewrite, `createScenarioAdapter({ modules: [...] })` accepts a complete replacement module set. All reporting and accounting outcomes still face the independent corpus. For an entire platform rewrite, implement the black-box interface directly without importing the bundled adapter or engine.

## The repair and verification loop

1. Run the existing regression corpus before generating new seeds.
2. Generate independent expected outcomes and save each case before candidate execution.
3. Compare all declared report rows, amounts, identities, and return results.
4. Preserve failures, reduce a useful case, determine whether the implementation or independent oracle is wrong, and add a hand-checked regression. Never replace a failing expected value with the candidate's output merely to pass.
5. Fix the implementation or explicitly revise a justified contract. Start a new run directory, replay the original failures, then expand the scenario family or use fresh seeds.
6. Reserve fresh seeds for a final check. Run the complete `npm run validate:assets` admission gate after the source freezes; it now includes a complex outcome campaign in addition to module coverage and the existing financial checks.
7. Measure larger workload performance separately after correctness passes.

An admission result means the recorded revision passed this declared contract, regression corpus, generated cases, and fault-sensitivity tests. It is not exhaustive verification. Adding another class requires extending both the module validation pack and independent scenario contract/oracle; the admission CLI rejects unknown classes rather than silently giving them equity/bond outcome evidence.

Current scope remains long-only USD cash equities and regular fixed-rate bonds. The complex generator uses day-one semiannual coupons, quarter-unit quantities, and moderate positive funded books; separate module/ledger suites cover other regular coupon frequencies, calendar edges, tiny quantities, invalid inputs, and numeric limits. Full historical XIRR/attribution generation, corporate actions, FX, shorts, tax law, irregular debt schedules and redemption need additional contracts and independent outcome fixtures. The existing standalone performance-calculation regressions do not turn those features into a historical portfolio reporting service.

For admitted instruments, accrued interest is linear in quantity. Lot reports calculate nonfinal lot accrual before flooring to the ledger quantum and place the remaining position-report residue on the final lot. Nonlinear products need a separately specified allocation policy; an inconsistent custom module is rejected if it would create a negative lot allocation.
