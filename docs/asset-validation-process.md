# Asset-class validation and admission process

An asset class can be **validated for its declared accounting scope at a particular source revision**. That status is evidence about the implemented contract, tested examples, generated cases, and rejected cases. It is not a claim that every security in the class, tax jurisdiction, or possible input is correct. A coverage percentage alone does not establish accounting correctness.

The current classes are long-only USD equities and regular fixed-rate USD bonds. The platform owns lots, disposal policies, settlement, cash, journals, corrections, and consolidation. Instrument modules own term validation, clean principal, clean market value, and accrued interest. Validation must exercise both the module and the platform paths through which its values reach reports.

## Run the local validation loop

```sh
npm run validate:assets
npm run validate:assets -- --rounds 8 --cases 64 --seed 99187 --output artifacts/asset-validation/additional-seeds
```

The default command builds the project, runs the full regression suite with native V8 coverage, and evaluates each registered asset across three deterministic seed rounds with 16 generated cases per disposal policy. A final repeat of the first seed checks input/output reproducibility. Reviewed semantic mutations must all be detected. The output directory contains `validation.json`, test/coverage evidence, individual round records, and failure reproductions. Existing output directories are refused; use a new path for every revision or rerun.

Admission also runs 36 independently calculated complex scenarios across equity, bond and mixed books and all six policies, plus a separate-process repeat, saving the complete expected outcome corpus. The [black-box scenario contract](black-box-scenario-validation.md) supports a completely replacement implementation and longer test-generation research campaigns. Its expected values come from an independent oracle rather than the existing engine.

For a faster development check, `npm run test:assets` builds and runs the dedicated asset and validation-harness tests. It does not issue admission. See the [recorded admission results](../artifacts/asset-validation/RESULTS.md) for the exact revision and evidence.

`--timeout-ms` bounds each child and `--budget-ms` bounds the whole run. Timeouts, crashes, incomplete outputs, changed sources, failed accounting checks, surviving mutations, and missing coverage block admission. The implementation is in `src/validation/cli.ts`; new asset packs belong in `src/validation/registry.ts`. The loop automates checking and evidence capture. Implementation repairs and changes to the accounting contract remain separately reviewable work, followed by a fresh run.

Replay a saved round after building with `node dist/src/validation/worker.js <run-directory>/bond-round-0.config.json` (use the recorded asset/configuration). The worker prints its result or complete financial failure reproduction. Replaying one round does not replace a fresh complete admission run.

```mermaid
flowchart LR
  A[Declare asset scope and independent expectations] --> B[Freeze source and test revision]
  B --> C[Coverage, regression, seeded checks and mutations]
  C -->|Failure| D[Save reproduction and add regression]
  D --> E[Review and repair implementation]
  E --> B
  C -->|All pass| F[Validate declared scope at this revision]
  F --> G[Measure reports and scale]
  G --> H[Research proposes next implementation]
  H --> B
```

The Astra/Boltzmann candidate grader runs a smaller independent financial gate with seeds `419` and `99187` and three cases per policy, alongside its contract and mixed-book checks. Failed candidates are ineligible for the performance archive or parent selection. Timing may be collected first to avoid inflating memory measurements with validation work, but it is accepted only after correctness passes. This candidate gate does not itself collect full module coverage or issue installed-revision admission; run `validate:assets` before adopting a candidate.

## Declare the contract before validating it

Each asset's validation registration must identify its production module, source files, dedicated unit tests, independent economic cases, generated-case adapter, deliberately faulty variants, and explicit exclusions. The asset/module and validation registries must agree exactly: duplicate registrations, an unknown class, or a module without a validation pack block the gate. Selecting a subset for investigation must not claim that the entire registry passed.

Record these decisions for every asset:

| Contract area | Required decisions |
| --- | --- |
| Instrument terms | Mandatory fields, allowed currencies and conventions, identifiers, valid dates, supported lifetime, and immutable versus mutable inputs |
| Units | Quantity units, price quotation, face value or contract multiplier, cash currency, clean versus dirty values |
| Numerical domain | Allowed scalar values, aggregate quantities and balances, product limits, precision, rounding mode, tie handling, and residual allocation |
| Events and lifecycle | Supported transactions, income entitlement, settlement, issue/maturity boundaries, events that must precede a report, and unsupported events that must reject |
| Lots and policies | Acquisition identity, basis convention, purchased interest, fees, partial/full disposal, method precedence, and pooled-average elections where supported |
| Reports | Exact output fields, valuation date semantics, included history, reconciliation equations, and rules for missing prices or unresolved lifecycle events |
| Public method preconditions | Which helpers require already validated terms, whether numeric/date arguments are always checked, and which zero-return cases are deliberate mathematical boundaries |

Equity price is cash per share. Bond price is clean price per 100 face, while quantity counts face-value units. Current fees are expensed and tracked separately from clean book cost; these records are not automatically tax basis. Current bond accrual supports ACT/365 and US 30/360, with regular annual, semiannual, quarterly, or monthly schedules. Declared zero-coupon behavior must be tested separately from coupon-paying debt.

The present module interface does not make new lifecycle accounting automatic. The engine and accounting reports currently contain bond-specific coupon, entitlement, and maturity checks. An additional class with different events or settlement/valuation semantics requires a reviewed platform extension and corresponding integration tests, not just a new module object.

## Required validation gates

| Gate | Evidence required to pass |
| --- | --- |
| Registration and contract | Every registered asset has a complete pack; module identity and supported scope match; no silent fallback to another asset's pack |
| Unit and branch coverage | Every executable line, function, and branch in the declared instrument implementation files is covered by successful tests; uncovered paths fail the gate rather than being ignored |
| Independent known-answer cases | Hand-calculated constants or separate exact/rational arithmetic establish principal, accrued interest, cash invoices, lots, realized P&L, income, and report totals |
| Adversarial boundaries | Invalid terms, malformed/nonfinite/negative values, zero/minimum units, rounding ties, maximum and aggregate values, date/calendar boundaries, and unsupported lifecycles reject or behave as explicitly specified |
| Generated and metamorphic cases | Reproducible seeded books exercise supported policies and compare independent quantities/cash/accounting expectations; valid transformations preserve only the economics they actually promise |
| Mutation sensitivity | Deliberately wrong economic implementations fail the appropriate oracle; the correct implementation passes before mutation results can count |
| Integration and regression | Full platform tests pass, including mixed assets, shared-lot policies, corrections, failure atomicity, holdings/accounting/tax-lot reports, and applicable API persistence paths |
| Evidence integrity | Inputs, seeds, sources, tests, scope, runtime, limits, results, and failure examples are recorded; a timeout, crash, missing result, or source change cannot become a pass |

Coverage reports apply to their declared files. Achieving full equity-module coverage does not mean the entire engine, API, or reporting implementation has full coverage. Shared platform behavior needs its own regression evidence. Unknown or unsupported behavior must remain listed even when every implemented branch is covered.

Independent oracles must not call the candidate or the baseline accounting engine to compute expected values. Comparing an optimized module with the existing module is useful compatibility evidence, but can preserve the same error in both. Exact integer or rational calculations are preferable for quantity and ledger reconciliation. If a report intentionally uses bounded significant-digit arithmetic, record the precise rounding policy and tolerance separately from exact ledger checks.

## Attempts to break an asset

Exercise these categories deliberately instead of relying only on random normal-sized trades:

- **Units and signs:** quantity versus face amount, price-per-100 scaling, zero marks, fractional units, a negative/malformed scalar in every numeric argument, and a valid scalar combination whose product or aggregate leaves the supported numerical domain.
- **Accounting conservation:** exact debit/credit balance, cash plus settlement exposure, lot quantities, remaining and realized cost, fee expense, income allocation, purchased interest recovery, and complete liquidation without stranded residuals.
- **Time and lifecycle:** invalid dates, leap and century rules, end-of-month schedules, coupon-day boundaries, pre-issue and maturity behavior, absent or duplicate income events, unresolved settlement, and an unsupported entitlement or redemption case.
- **Disposal behavior:** FIFO, LIFO, HIFO, LOFO, explicit selections, and elected pooled average where supported; equal-cost ties, one-unit residues, partial sales, multi-lot sales, and original acquisition lineage after lots close.
- **State and reuse:** changed prices or terms after a prior calculation, cache eviction and cache-key collisions, independent portfolio/instrument instances, detached result data, idempotent retries, and failure before any state becomes visible.
- **Historical behavior:** effective-date and recorded-at cutoffs, corrections with settlements referencing the original trade, successful replay equivalence, and deliberate invalid/branching corrections.
- **Report completeness:** every open position and relevant history row appears once, no invented portfolio or instrument appears, and per-lot/per-position totals reconcile with per-portfolio and consolidated reports.

Metamorphic rules need explicit preconditions. Splitting a trade can change fees, lot identities, or rounding, so unrestricted split-trade equality is not a valid oracle. Reordering same-day events can change lot selection, entitlement, or cash availability; only independent operations with unchanged economic sequencing should be permuted. Price changes should alter valuation while leaving acquisition cost and realized history intact.

A useful minimum mutation catalogue includes wrong equity quantity/price multiplication, nonzero equity accrual, omitted bond face scaling, clean/dirty confusion, the wrong day-count denominator, failure to reset accrual on a coupon date, use of stale calendar terms, silent acceptance of invalid terms, wrong disposal cost, omitted purchased-interest recovery, and missing/duplicated report rows. Record which invariant kills each injected fault. A finite set of semantic mutations demonstrates sensitivity to those faults; it is not an exhaustive mutation score or proof against arbitrary errors.

## The repeatable loop

1. **Freeze the proposal.** Record the module, shared dependencies, contract, tests, seed set, and resource limits. Keep the approved accounting contract separate from an implementation candidate.
2. **Run the complete gate.** Start with deterministic independent fixtures, then adversarial and generated cases, mutation sensitivity, coverage, and platform regressions. Accuracy gates precede performance grading.
3. **Preserve any failure.** Save the asset, seed/case index, policy, instrument terms, complete event sequence, report cutoff, expected versus observed value, error, and source identities. Infrastructure failures remain incomplete evidence.
4. **Reduce and explain.** Find a smaller replay that still fails and identify whether the defect is in the implementation, the contract, or the oracle. Do not “fix” an oracle by regenerating its expected output from the candidate.
5. **Repair and lock in the example.** Correct the implementation or explicitly reviewed contract, add the smallest meaningful regression, and rerun the failing case plus the whole asset gate. Changes to shared code require both current asset classes and the full regression suite.
6. **Run fresh seeds.** Keep deterministic regression seeds, add reproducible exploration seeds, and retain a separate seed set for the final check. Failed seeds become permanent cases. More passing seeds increase tested coverage; they do not prove exhaustive correctness.
7. **Issue a scoped result.** Only a complete passing run may say validated for the declared scope. Record the tested source revision, coverage files, case counts, mutation catalogue, exclusions, and numerical policy. A later relevant code/contract/test change makes that evidence historical until the gate runs again.
8. **Measure performance separately.** Use the existing workload library and repeated benchmark protocol after correctness passes. A faster candidate that fails accounting is rejected. A capacity timeout is a capacity result, not evidence that the accounting is wrong or correct.

A model may propose tests, counterexamples, or repairs during this loop. It must not promote its own candidate by changing the grading rules, dropping failing cases, loosening tolerances, or rewriting independent expected results without an explicit accounting justification and review. The local validation loop should remain useful without a paid model connection.

## Adding the next class

Start with one narrowly specified product, for example a particular fixed convention, rather than claiming all debt or all derivatives. Add the TypeScript asset discriminator and production module, decide which lifecycle responsibilities belong in the platform, and register a dedicated validation pack. Add independent known-answer examples before asking a model to optimize the implementation. Include mixed-book cases with both existing classes so consolidation and shared cash/lot behavior are exercised.

A module without an approved scope and complete validation evidence remains unvalidated. An unsupported feature remains unsupported even if a related product passes. The authoritative current scopes are registered in `src/validation/registry.ts`, with lifecycle details in [asset expansion](asset-expansion.md) and [foundation accounting](foundation-accounting.md). Several FX/derivative, corporate-action and redemption lifecycles now have bounded implementations; this does not admit every variation of those products. Short cash securities, full foreign-security books, jurisdictional tax rules, impairment/defaults and complete exchange calendars still require additional specifications and evidence. See [accounting foundations](accounting-foundations.md) and [platform boundaries](architecture.md).
