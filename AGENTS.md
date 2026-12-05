# Agent working guide

## Objective and boundaries

Maintain a reproducible TypeScript accounting engine. Preserve the distinction between implementation tests, independently calculated synthetic expectations, externally observed facts and real custodian reconciliation. Read [docs/handoff.md](docs/handoff.md) before beginning a new task and [docs/release-readiness.md](docs/release-readiness.md) before making release claims.

The public workflow is opening custody import → immutable events → persisted replay → reports → scoped reconciliation. Do not create a second accounting engine inside an adapter or reconciliation handler.

## Commands

From the repository root, use Node.js 24:

```sh
npm ci
npm run build
npm test
npm run qualify
```

Run targeted tests while developing, then the affected integration checks. The root scripts define the portable suite. Legacy research packets and old benchmark archives are not prerequisites for the public default workflow. Do not silently skip a required check; state which command ran, its result and its scope.

## Repository map

- `src/core/`: event semantics, lot allocation, journaling and replay.
- `src/instruments/`: instrument definitions and accounting implementations.
- `src/api/`: validation, persistence, API and import transaction boundaries.
- `src/reports/`: projections and performance calculations, including explicit flow timing.
- `src/validation/`: adapters and independent-result comparisons.
- `test/fixtures/synthetic-custody-v1/`: frozen reference inputs and expected outputs.
- `docs/`: current contracts and historical research context. The documentation index identifies the distinction.

## Accounting rules for changes

1. Preserve exact money and quantity representations. Do not introduce binary floating-point arithmetic for journal amounts, lot basis or cash.
2. Preserve effective, trade, settlement and recorded dates as distinct facts when supplied. Never infer missing source facts as zero.
3. Opening equity is not an external investment flow. Opening lots retain acquisition dates and basis provenance; do not manufacture purchases or deposits to populate state.
4. Report revisions and import idempotency must be durable across process restart. A connection-local cache token is not a public ledger revision.
5. Validate batches inside the transaction that commits them. Failed commits must leave no partial instruments, events, source rows or receipts.
6. Keep observed closing figures separate from accounting inputs. Prices may be supplied valuation inputs; label their role explicitly.
7. Never change frozen expected results merely to match a candidate. If an oracle is wrong, preserve the old version, independently justify the correction and version the replacement.
8. Declare unsupported instruments, basis conventions and incomplete observations. A partial comparison must not become a whole-account pass.

## Collaboration and review

Assign distinct file ownership when agents work concurrently. Coordinate changes to types, event schemas and report contracts before editing shared files. Preserve unrelated edits and immutable evidence. New runtime dependencies need a concrete purpose; prefer the installed toolchain.

For a handoff, identify changed paths, executed checks, current evidence, known gaps and the next useful action. Keep command examples relative to the repository root. Do not embed workspace-specific paths, private account data, credentials or generated databases in committed files.

## Release discipline

Use a new artifact directory for each qualification or benchmark run. Record source revision or digest, fixture hashes, runtime and command. Review the staged file list and data provenance before a public release. A pass from an older research build is not a pass for a newly modified build.
