# Release readiness

This is the source repository for [Basis](https://github.com/alexdfirestone/basis). Publication and remote CI status must be checked separately from local qualification. The MIT license applies to original code and fixtures; external documents and datasets require separate treatment.

## Release gate

The public candidate must install and build from its included files, pass its portable regression suite, and run the synthetic import-to-report qualification without a research workspace, private absolute paths or untracked source documents. The qualification must compare all supported daily accounting outcomes and retain explicit limits for unsupported observations.

The December 5, 2026 clean export of the staged release passed **1,113 portable tests, zero failures and zero skips**. Its complete HTTP/SQLite qualification passed **40,910 comparisons across two runs**, including reopen, and **11 operational controls**. Each run compared 360 daily portfolio rows, 1,080 holdings, 1,934 lots and 14 disposal allocations for the independent synthetic book. The normalized results matched before and after reopen. The independent reference checker separately passed **12,171 arithmetic assertions**.

[The public evidence copy](qualification/latest.json) retains fixture hashes, comparison scope, normalization conventions, controls and result digests. It records build, type check, regression, workflow qualification and independent-reference checks from an export containing only staged files. The export reused freshly installed dependencies and had no ignored research archive or raw downloads. Source, tests, build scripts and package configuration had the same digest before and after verification. Publication and remote CI remain distinct checks. A historical admission from another source snapshot does not qualify a changed release. New receipts should retain source revision or digest, fixture hashes, command, runtime and covered fields.

The runnable client in [the import walkthrough](import-workflow.md) was smoke-tested on December 5, 2026 against an isolated temporary SQLite database and an ephemeral localhost port. Validation, commit, identical retry and the pinned $100 cash comparison passed. This documentation check is separate from the full 90-day qualification and regression suite.

## Publication inventory

Include source, dependency lockfile, portable tests, original synthetic fixtures, current documentation and CI configuration. Exclude dependencies, compiled output, SQLite files, credentials, imported private accounts, generated artifacts and historical candidate workspaces.

The inherited research tree contains hash-bound oracle packets with third-party PDFs, HTML and excerpts. Removing a raw file from a frozen packet breaks its verification; rewriting that packet's manifest erases the original evidence. Those packets and their dependent tests remain outside the public portable suite. The [dependency inventory](public-test-boundary.json) records 41 fully excluded test files and the exact partial boundaries in two public test files. The normalized snapshot shape, calendar and byte-hash assertions remain public; verification of excluded raw source bytes and two complete reference-loop tests remain archived with their original file hashes. No source manifest or frozen expected answer was rewritten. A new public oracle revision requires a documented redistribution basis and independent qualification.

Similarly, `data/raw/`, historical market downloads and broker-published sample statements are not covered merely by the code license. Source manifests and URLs can document optional retrieval. Check terms and requirements before redistributing a downloaded file or normalized extract. See [data/LICENSE.md](../data/LICENSE.md).

## Claims supported by the first workflow

- The included synthetic book provides independently calculated daily answers for its stated USD equity/fund/fixed-bond cases and lot elections.
- The recorded engine/API qualification establishes agreement for the fields, dates and tolerances in its receipt, including normal replay, SQLite reopen and the listed operational controls.
- Reconciliation of submitted fields is scoped; it is not certification of a complete real account.
- No performance number is a general capacity guarantee. Report the measured workload and resource context.

## Before publication

Review the staged file list, license/data inventory, generated-file exclusions and fresh-checkout commands. The selected destination is `alexdfirestone/basis`; preserve its existing history. Add a maintainer contact and enable private vulnerability reporting if appropriate. Record the published commit and the observed remote CI outcome separately from local results.
