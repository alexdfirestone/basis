# Continuing the report optimization loop

The November 30 campaign uses real Astra session agents to propose TypeScript implementations, isolated candidate directories, deterministic Boltzmann parent selection, and a separate correctness and measurement controller. See [the campaign protocol](../artifacts/report-loop-20261130/PROTOCOL.md) and [genealogy](../artifacts/report-loop-20261130/search-state.json). The scripts do not pretend to call a model: an unfulfilled request explicitly records `modelInvocation.performed: false`.

## Selection and proposals

Run from the project root, choosing a new request filename:

```sh
python3 scripts/report-search-next.py \
  --manifest artifacts/report-loop-20261130/confirmation/manifest.json \
  --exclusions artifacts/report-loop-20261130/external-exclusions.json \
  --iteration 6 --seed 4266 \
  --output artifacts/report-loop-20261130/astra-request-next.json
```

The selector verifies the saved measurement controller and current parent fingerprint. It removes revisions rejected by later adversarial tests, chooses one exact workload/resource cell, and restricts candidates to its three-objective median Pareto set. For each eligible candidate it calculates

`energy = Σ weight × log(cost / best cost)`

over report wall time, process CPU time and whole-worker peak RSS. Positive random weights sum to one. The parent probability is proportional to `exp(-(energy - minimum energy) / temperature)`, where `temperature = max(0.03, 0.5 × 0.9^iteration)`. The seed, weights, energies, draw and probabilities are saved. A one-member Pareto set has selection probability one; that draw adds no diversity. Selection guides exploration, not promotion.

Give the request and its referenced source to an actual Astra agent. The response must identify the request, parent digest, new candidate directory, actual model, changed files and hypothesis. Review the changes before execution. Keep the measured parent and baseline unchanged. The session operator can perform this review; no additional user confirmation is inherent in the workflow.

## Correctness before speed

Build each new directory and run the full existing suite plus tests designed to falsify its hypothesis. Financial semantics, precision, lot ordering, custom module behavior and lifecycle errors are part of the contract. Keep original expectations and every counterexample. A fallback must preserve the original arithmetic and error order for inputs outside a proved fast path.

The final admission command runs all tests with mandatory 100% instrument-module line, branch and function coverage, independent checks under six lot methods, semantic mutations and fresh complex outcomes:

```sh
report_lab_root="$PWD"
(cd experiments/report-loop-20261130/final && \
  node dist/src/validation/cli.js --rounds 3 --cases 16 --seed 20261130 \
  --output "$report_lab_root/artifacts/report-loop-20261130/new-admission")
```

Substitute a newly built candidate directory when evaluating another revision. Run from that candidate directory so the scenario source and compiled-file fingerprints describe the same tree. Do not run a frozen baseline's admission CLI to validate candidate tests. Coverage applies to the instrument files; it is not proof that every report path or possible financial scenario is correct.

The [scenario adapter factory](../scripts/report-search-scenario-adapter.py) routes the trusted independent scenario projections through the candidate's eight-report bundle. It preserves journal and TWR projections, checks the full bundle shape and reconciliation, and records all transitive compiled dependencies. Verify that entire recorded file set before and after replay. The saved 594-, 432- and 36-case corpora can be replayed without changing their expected outcomes. See [the black-box contract](black-box-scenario-validation.md).

## Measurement and confirmation

```sh
python3 scripts/report-search-bundle.py \
  --plan artifacts/report-loop-20261130/confirmation-plan.json \
  --output artifacts/report-loop-20261130/new-measurement
```

For a new candidate, copy the plan to a new filename and change its variant identity/root before execution. Plans, outputs and source identities are immutable once measured. Use `mode: "legacy"` for the original separate reports and `mode: "bundle"` for the integrated API. The latter has a real whole-bundle timer and no invented attribution of time to individual reports.

The controller uses sequential fresh processes, randomized paired blocks, a canonical baseline reference and exact dataset/state/eight-report digest checks. Generate and verify outside the report timer. CPU and wall time are separate measurements. Whole-worker RSS includes ingestion, verification and report history; a V8 heap limit is not an RSS cap. CPU affinity does not reserve dedicated cores. Do not run builds, tests, plots or other heavy jobs alongside timed workers.

Rotate workload shapes, seeds, lot policies, portfolio counts, instrument counts and history depth. Retain capacity failures rather than averaging only survivors. Freeze a finalist before fresh confirmation; do not tune on the confirmation results. If a correctness defect requires a change, use a new revision and a new confirmation campaign. Keep screening estimates separate from confirmation, resample paired process blocks rather than warm calls, and do not combine unlike workloads into a single frontier.

The November 30 confirmation design covers a CPU/heap grid, seven other workload/policy shapes and separate million-trade equity and bond books. The figures show measured CPU/RAM costs rather than assumed cloud dollar prices. HTTP/SQLite replay, serialization and standalone performance calculations need their own experiments; this campaign times accounting, holdings and tax-lot report generation from replayed states.

Promote only after the independent accounting gates, complete measurements and source/evidence audit pass. Keep the previous implementation and rejected observations for comparison. The current setup supports an autonomous session loop and reproducible continuation. A continuously running unattended model service still needs an authenticated provider, an explicit budget and suitable generated-code isolation.
