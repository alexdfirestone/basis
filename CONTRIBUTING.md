# Contributing

Start with [README.md](README.md), [AGENTS.md](AGENTS.md) and [docs/handoff.md](docs/handoff.md). Small changes with explicit accounting scope are easier to review than broad instrument-support claims.

## Development

Use Node.js 24 and npm from the repository root:

```sh
npm ci
npm run build
npm test
npm run qualify
```

The qualification book is synthetic and self-contained. Python 3 can run its independent arithmetic checker. Runtime code, instrument modules and API contracts are TypeScript; auxiliary research tools may use Python for independent calculations and figures.

## Before changing accounting behavior

Describe the triggering events, instrument terms, date convention, quantity units, lot method, rounding policy and expected outcomes. Cite an authoritative source for externally defined rules, or label the convention synthetic. Decide which layer owns the change: instrument economics, core ledger, persistence, reporting or source adapter.

Expected results should be independently calculated. Prefer tests of cash, holdings, lots, journals, income and returns over tests that mirror implementation internals. Include settlement boundaries, partial disposal and correction/replay cases when relevant. Negative tests should demonstrate a specific failure mode.

Keep existing API behavior compatible unless the contract is deliberately versioned. Test persistence and reopen when changing stored data, import receipts or revision identifiers. For a cache or optimization change, verify the same outputs with the cache disabled and after invalidation before measuring speed.

## Pull requests

Explain the problem and resulting behavior first. Include relevant commands and results, affected conventions and remaining limits. Attach or link a small reproducible fixture when it improves review. Do not include generated databases, machine-specific paths, private customer statements or downloaded documents without a redistribution basis.

Performance claims need a reproducible workload, raw observations, correctness comparison, runtime version and CPU/RAM context. A single timing or a warm repeated request is not a general throughput claim. Do not increase tolerances or remove failing cases to obtain a better benchmark.

## Data and licensing

Contributions of code and original fixtures are under the repository's MIT license. Check [data/LICENSE.md](data/LICENSE.md) for external data. Preserve source URLs, retrieval dates and checksums. Reported source facts and derived synthetic events must remain distinguishable.

## Security issues

Follow [SECURITY.md](SECURITY.md). Do not put live credentials or confidential account information in a public issue.
