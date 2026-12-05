# Research controller

The first implementation separates module proposals from accounting specification and grading. Astra's session agent authored `src/research/candidates/bond.ts`. The baseline modules remain unchanged. The controller never substitutes a fake model response when model access is absent.

## Run a reviewed experiment

From the project root, compile with `npm run build`, then run:

```sh
node dist/src/research/cli.js compare dist/src/research/candidates/bond.js --reviewed --model gpt-6.2-astra --repeats 5 --id astra-bond-calendar-cache-v1
```

The trusted grader lives in `src/research/grade.ts`. It imports the candidate's `createCandidate()` export. It runs contract fixtures, ledger/report comparisons, and the measured workload. It emits one JSON object with `correct`, `metrics.runtimeMs`, `metrics.peakRssMb`, optional `metrics.reportMs`, and `details`. A correctness failure excludes a candidate regardless of speed.

Every paired round uses fresh child processes and seeded random ordering. Reported runtime is the median; memory is the maximum observed process peak RSS. The child heap limit is **not** a total-RSS limit. Each child has a wall-time and output cap. Manifests under `artifacts/research/` contain all raw trial results, reference and candidate metrics, Node/host information, configuration, input provenance, source SHA-256, and protected source/test hashes. Hash changes invalidate the run, including edits by a concurrent development agent.

These are workload-specific measurements, not evidence of production readiness or actual manager workloads. Equality to the reference is necessary but does not establish that every accounting rule in the reference is correct. Independent fixtures and accounting review remain essential.

## Boltzmann selection and archive

Only correct candidates with finite positive measurements can be selected. Weight is `exp(-(log(runtime)-log(bestRuntime))/temperature)`, normalized after subtracting the best energy for numerical stability. Zero temperature chooses only the fastest candidates; ties share weight. A seeded generator makes selections reproducible. Temperature cools from 0.5 by 0.95 per iteration to a floor of 0.03.

The Pareto archive keeps nondominated runtime/memory tradeoffs. Runtime drives this initial exploration objective; report-specific objectives can be introduced as a separately versioned policy, with separate archives for distinct workloads. Do not mix different benchmark configurations or machines in a selection archive.

```sh
node dist/src/research/cli.js prepare-next artifacts/research/EXPERIMENT.json --iteration 1
node dist/src/research/cli.js loop artifacts/research/EXPERIMENT.json --max-iterations 3 --max-runtime-ms 600000
```

The resumable loop writes `artifacts/research/loop/state.json` and `request-N.json`. It exits with `awaiting-model` until a genuine response exists; it does not claim to have made a model call. A response has this shape:

```json
{
  "parentId": "ID from request-N.json",
  "candidateId": "unique-candidate-id",
  "compiledPath": "dist/src/research/candidates/next.js",
  "model": "actual configured Astra model ID",
  "reviewed": false,
  "rationale": "What changed and why"
}
```

Save it as `response-N.json`. A trusted operator reviews the generated source and marks it reviewed before execution on this host. Rerun the same command to resume. The controller validates the selected parent, reserves enough remaining runtime for a full paired experiment, grades the response, adds valid nondominated candidates, and writes the next request. Never let the proposal model mark its own output reviewed. Run only one controller against a loop directory at a time.

## Execution boundary

This machine does not support the tested `unshare --net`/bubblewrap isolation. Node 24's permission model does not block network access and is not a hostile-code sandbox. Accordingly **unreviewed candidate execution is disabled**. Reviewed execution scrubs inherited environment variables, restricts filesystem access to read-only project files, denies child processes/native addons/workers through Node permissions, enforces a wall timeout and V8 heap cap, and verifies protected hashes before/after each trial. Those checks are defense in depth, not a claim of complete malicious-code containment. Candidates share a process with the grader, so hostile code could falsify measurements; review is mandatory on this host.

In the managed cloud shell, default network restrictions also block IPC sockets used by child-process pipes and the Node test runner. Execute the reviewed harness with the environment's network permission when needed; that permission does not turn the child into an isolated sandbox.

A later truly autonomous execution deployment needs a verified OS/container sandbox with read-only mounts, no secrets, no network egress, CPU/memory limits, and an external trusted grader. That is the prerequisite to remove review, not an optional code flag.

## Optional local Astra proposal service

`research-agent/` is a separate Eve project initialized per the agent-building skill. It is not deployed, running, or connected to paid model calls. Its package currently requires Node 26; the accounting application runs on this computer's Node 24. The Eve service is therefore optional scaffolding until a compatible runtime is selected and verified.

Its model selection fails before calling a provider unless these are configured:

- `ASTRA_GATEWAY_MODEL`: verified provider/model ID; there is no fallback model.
- `ASTRA_MAX_INPUT_TOKENS`, `ASTRA_MAX_OUTPUT_TOKENS`, `ASTRA_MAX_COST_USD`: explicit positive session limits.
- `PORTFOLIO_PROJECT_ROOT`: the accounting project's absolute path, for staging proposals.
- The selected gateway's authenticated connection.

Built-in shell, file, and delegation tools are disabled. Its one authored tool stages proposal TypeScript and metadata as **unreviewed**, without execution or promotion. Supply the selected request, parent source, and profiling evidence in the model input. Complete provider/runtime integration and a hard external spending cap before unattended generation: Eve usage limits are checked between model calls and a call may exceed the threshold before its usage is known. No paid model budget has been assumed or consumed by this scaffold.

## Next research priorities

Add independently calculated accounting fixtures, broader hidden corpora, per-workload archives, uncertainty-aware acceptance thresholds, model usage accounting, crash-safe whole-loop runtime reservations, and OS isolation. Expand optimization beyond instrument modules only after protecting mixed-asset aggregation semantics. Include cold caches, adversarial date distributions, cache capacity pressure, corrections, concurrent report traffic, and storage costs in future workloads.
