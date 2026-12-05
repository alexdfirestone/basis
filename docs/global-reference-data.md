# Global accounting reference evidence

The frozen input is [`data/global-reference/normalized/global-reference.json`](../data/global-reference/normalized/global-reference.json). It contains **531 exact-string observations**, **81 broker rows**, **two bounded holiday calendars**, **six published calculation examples**, and **37 separately classified derived checks**. This package is additive: the earlier `data/reference-books` and experiment archives remain unchanged.

## Evidence boundaries

`classification: externally-reported` means a field was printed by its source. The more specific `evidenceKind` is mandatory when describing its strength:

| Evidence kind | Contents | What it establishes |
| --- | --- | --- |
| `central-bank-reference-rate` | 84 ECB EUR quotes, three currencies across 28 dates | Observed daily informational reference fixings; no execution price or custodian holding |
| `standards-reference-data` | USD, EUR, GBP, JPY and KWD minor units | SIX's 2026-09-17 ISO 4217 snapshot; no complete historical currency revision ledger |
| `government-calendar-date` | 16 England/Wales holidays in 2025 and 2026 | Official public bank holidays; no automatically inferred exchange or joint settlement calendar |
| `broker-published-sample-field` | 409 fields from IBKR's 2017-09-18 sample statement | Exact foreign position, opening-lot, cash and conversion fields in an illustrative broker document; no authenticated client book |
| `government-published-hypothetical-example` | 17 Treasury/DMO observed numbers | Published worked calculations; no actual investor transaction or cash receipt |
| `independent-derived` | Arithmetic checks and a difference between two ECB fixings | Our computation from identified inputs; never an externally reported NAV, return or account history |

Parsed HTML row IDs are locators assigned by the normalizer, not broker-issued lot identifiers. No complete custodian daily book has been fabricated. Synthetic transaction dates, account identities, face amounts, cash events and daily prices must remain visibly synthetic even when using an observed quote or published calculation convention.

## Ready-to-bind anchors

All numeric fields remain strings. Observation IDs are stable; `brokerRows[].observations` maps each field to an observation ID, and `values` contains the directly parsed values.

| Anchor | Exact fields | Binding |
| --- | --- | --- |
| ECB EUR/USD | 2025-04-17 `1.136`; 2025-04-22 `1.1476`; 2025-04-23 `1.1415` | IDs `ecb-2025-04-17-EUR-USD`, etc.; units **USD per EUR**. Synthetic trade/settlement date roles must be disclosed. |
| ECB EUR/GBP and EUR/JPY | 2025-04-17 `0.85873`, `161.98`; 2025-04-22 `0.85858`, `161.05` | Quote orientation is foreign units per EUR. Inverse or cross rates are derived, not observed. |
| Currency scale | EUR/USD/GBP `2`; JPY `0`; KWD `3` | `iso4217-{CCY}-minor-unit`; no rounding mode is prescribed by this field alone. |
| Bounded calendars | `GB-ENGLAND-WALES-2025`, `GB-ENGLAND-WALES-2026` | `validFrom`, `validThrough`, `holidays`, `weekendDays:[0,6]`. Weekend policy is an explicit fixture choice. Easter 2025 holidays are April 18 and 21. |
| EUR stock summary | ENGIp quantity `4000`, price `14.2750`, value `57100.00`, basis `72209.01`, unrealized P/L `-15109.01` | Broker row `ibkr-20170918-row-276`, with historical opening rows immediately after it. |
| EUR bond | GOTVER quantity `100000`, price `116.7280` percent of par, value `116728.00`, basis `104532.50`, accrued interest `5342.47` | Row `ibkr-20170918-row-437`. Legal coupon, daycount and callable terms are not supplied by a label. |
| Foreign cash summary | EUR `1007261.52`, cost FX `1.1271724`, signed USD basis `-1135357.43`, close FX `1.1955`, USD value `1204181.15`, unrealized `68823.72` | Row `ibkr-20170918-row-508`; broker's signed cash-basis convention is retained. |
| Foreign cash opening lot | Coupon-origin EUR `471.18` on 2017-08-08; cost FX `1.1753`; signed USD basis `-553.78`; closing USD value `563.30`; unrealized `9.52` | Row `ibkr-20170918-row-509`. This is a printed FX cash lot, not a complete bond coupon schedule. |
| Broker reporting FX | EUR/USD `1.195500`; GBP/USD `1.349700`; JPY/USD `0.008963` | Rows 767, 768, 773. All quotes are **USD per foreign unit**, unlike ECB's EUR denominator. |
| Treasury short first coupon | Face `20000`, rate `0.08375`, 182/184 of a half-year, cash `828.40` | `treasury-coupon-example-short`; issue 1990-07-02, payment 1990-12-31, nominal period 1990-06-30 to 1990-12-31. |
| Treasury long first coupon | Face `7000`, rate `0.07875`, 74/184 of a half-year plus a full half-year, cash `386.47` | `treasury-coupon-example-long`; issue 1990-12-03, first payment 1991-08-15; explicit nominal periods span 1990-08-15 through 1991-08-15. |
| GBP actual/actual accrued interest | Per GBP100, `83/184 × 6/2 = 1.353261` rounded to six decimals | `dmo-1998-regular-ai`; historical DMO worked example. Separate ex-dividend example is `-0.158967`; ex-dividend adjustment is not a daycount rule. |
| Treasury ACT/360 projected FRN | Face `100`, index `0.00095022819`, spread `0.00120`; rounded daily accrual `0.000597286`; 92-day projection `0.054950312` | `treasury-act360-projected-frn-20120731`; hypothetical 2012 example, with prescribed intermediate rounding, not an observed realized coupon. |

Treasury first coupons use nine-decimal daily-per-USD1000 rounding before cash is rounded to cents. Direct ICMA rational multiplication agrees at cents for these short/long anchors, but the published sub-cent intermediates are different and must not be presented as identical. The FRN example similarly rounds daily accrual before multiplication. The normalized terms retain these differences.

Two broker stock lots have half-cent multiplication differences: row 283 computes `3097.6750` versus printed `3097.68`; row 285 computes `2612.3250` versus printed `2612.32`. These are preserved, consistent with half-even monetary display. The other 34 quantity/close-price checks match exactly. A consumer must compare source display precision separately from internal exact values.

## Sources, preservation and reproduction

[`downloads.json`](../data/global-reference/downloads.json) records source URLs, retrieval timestamps, SHA-256 digests, byte counts, source kinds and reuse limits. The raw files were retrieved on 2026-12-02. The Treasury snapshot is reused by path and digest from the earlier archive. `borrowed-inputs.json` also pins the earlier normalized Treasury input by hash; its observations cannot silently drift. The ECB archive contains 7,148 dated rows from 1999-01-04 through 2026-12-01; normalization selects 28 dates around year-end, Easter, and the latest complete week without filling weekends or holidays.

Run from the repository root:

```sh
python3 data/global-reference/normalize.py
```

This is an offline standard-library parser plus the `pdftotext` command. It checks every available source digest, directly parses CSV/XML/JSON/HTML, verifies reviewed DMO PDF transcription against fresh text extraction, and regenerates the normalized JSON deterministically. It does not import the portfolio engine, mutate prior evidence or build/run the shared TypeScript suite. The JSON records the normalizer's own hash.

`python3 data/global-reference/fetch.py` validates and retains the frozen snapshots, including recorded unavailable sources. **Only `--refresh` replaces them** and retries unavailable URLs; a refresh changes the evidence snapshot and should be reviewed before regenerating expectations. Source-file integrity and semantic assertions are intentionally fail-closed.

Primary source links: [ECB historical FX archive](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist.zip), [SIX ISO 4217 List One](https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml), [GOV.UK bank-holiday JSON](https://www.gov.uk/bank-holidays.json), [IBKR daily sample](https://www.interactivebrokers.co.uk/images/common/Statements/sample_default_individual_daily.html), [DMO convention paper](https://www.dmo.gov.uk/media/cp1linix/convention_changes.pdf), and [Treasury 31 CFR Part 356](https://www.govinfo.gov/content/pkg/CFR-2025-title31-vol2/xhtml/CFR-2025-title31-vol2-part356.html).

ECB reuse requires source acknowledgement; its fixings are informational. GOV.UK data is Crown copyright under the Open Government Licence subject to its exceptions. The Treasury regulation is a US government publication. Free public access to SIX, IBKR, ISDA and DMO material does not by itself establish unrestricted redistribution; the manifest records rights uncertainty instead of assigning an invented open-data license.

## Remaining evidence gaps and later products

The official [ISDA 1999 Actual/Actual paper](https://www.isda.org/a/pIJEE/The-Actual-Actual-Day-Count-Fraction-1999.pdf) returned HTTP 403 on direct and search-tool retrieval. Its numbers are **not** used in normalized expectations. ACT/ACT ISDA tests must remain independently derived until a primary snapshot can be frozen. DMO and Treasury examples support specific ICMA-style and ACT/360 calculations, not every ISDA convention.

The IBKR sample contains EUR securities and cash; GBP/JPY appear only in its conversion table. It lacks a complete prior transaction/settlement history, daily NAV series and full bond legal terms. The separate 2010 execution sample is preserved as a future option-trade candidate; despite its account permission label it is not a foreign-currency transaction book.

[`source-queue.json`](../data/global-reference/source-queue.json) records compact, primary-source candidates for later inflation-linked, floating-rate, futures/options, amortizing mortgage, municipal and OTC batches. It distinguishes already frozen raw examples from uncollected candidates. Queue entries are not implementation or validation claims. In particular, ECB spot quotes cannot stand in for forward prices, discount curves, swap confirmations or actual derivative cashflows.
