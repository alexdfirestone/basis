# Changelog

## Unreleased

- Prepare a standalone TypeScript portfolio-accounting repository with contributor and agent handoff guidance.
- Add an opening-custody import and scoped reconciliation workflow alongside existing accounting and historical-report APIs.
- Add a frozen 90-day synthetic custody book with four lot elections and independently checked daily outcomes.
- Establish a portable import-to-report qualification entry point and CI configuration.
- Document excluded raw-data and research-archive checks, preserving original tests and frozen expected results; retain normalized public-data checks.
- Add a reproducible HTTP workflow benchmark for measured resource and latency smoke checks.
- Qualify a clean staged release export on December 5, 2026: 1,113 portable tests passed without failures or skips; the 90-day HTTP/SQLite workflow passed 40,910 comparisons and 11 operational controls, including reopen and correction behavior. The separate reference checker passed 12,171 arithmetic assertions.

Qualification results and current limitations are recorded in [release readiness](docs/release-readiness.md) and [the evidence receipt](docs/qualification/latest.json). These entries describe the local development milestone, not a claim of external custodian reconciliation or a tagged release.
