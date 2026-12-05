# Data provenance and licensing

The root MIT license covers original software and original synthetic fixtures contributed to this project. It does not grant rights to third-party statements, market downloads, issuer documents, standards publications or other externally sourced material.

## Included synthetic workflow fixture

`test/fixtures/synthetic-custody-v1/` contains a deliberately defined synthetic scenario and original expected observations. It is not an actual investor account, custodian export or reconstruction of a named firm's trades. The fixture records its own conventions and hashes.

## Research sources

The inherited research workspace contains several categories of external evidence:

| Category | Provenance records | Publication treatment |
|---|---|---|
| SEC 13F and issuer ETF holdings | `data/provenance.json`, `docs/data-sources.md` | Source-specific review; downloaded data is not licensed by MIT. |
| Broker sample statements and issuer documents | `data/reference-books/downloads.json` | Keep original source labels, URLs and hashes; do not represent samples as actual accounts. |
| Historical market and FX observations | `data/historical-research/manifest.json`, `data/incremental-history/downloads.json` | Check source terms for raw data and derived extracts. |
| Global reference observations | `data/global-reference/downloads.json` | Preserve source and missing-data semantics; review each upstream source. |
| Contractual examples and oracle source packets | Oracle packet manifests and source indexes in the research archive | Some packets bind external PDFs, HTML or excerpts; do not redistribute them under the code license. |

Public availability is not the same as an open redistribution license. United States government documents, issuer filings, vendor data and privately authored standards can have different terms. This inventory is a provenance boundary, not a legal determination for each source.

Raw-download directories are ignored by default. Some legacy tests require these files and belong to the optional research qualification path rather than the self-contained public workflow. Do not silently replace unavailable external observations with synthetic values or weaken an old manifest to remove the dependency.

When adding data, record its source URL, retrieval date, as-of date, checksum, transformation steps, units, missing-value semantics and redistribution basis. Keep inferred or generated fields separate from reported facts.
