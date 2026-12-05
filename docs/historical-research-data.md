# Frozen historical market inputs

The research dataset contains actual 2022–2025 market observations. The ledger events generated from them are synthetic. These files do not reconstruct a custodian book, a firm's transactions, or a historically investable strategy.

The frozen normalized input is [`data/historical-research/market-data.json`](../data/historical-research/market-data.json). [`manifest.json`](../data/historical-research/manifest.json) records raw-file URLs, retrieval completion timestamps, SHA-256 hashes, units, observed rights information, normalization checks and output hashes. Raw files are retained beside the manifest. Data were downloaded on December 1, 2026; this is a retrospective snapshot, with no claim that revisions or publication lags match information available at each historical close.

| Input | Source | Observations, 2022–2025 | Interpretation |
|---|---|---:|---|
| MSFT daily close | [Yahoo Finance chart](https://query1.finance.yahoo.com/v8/finance/chart/MSFT?period1=1640995200&period2=1767225600&interval=1d&events=div%2Csplits) | 1,003 | USD per share, `quote.close`, rounded to cents |
| MSFT dividends | [Microsoft Investor Relations](https://www.microsoft.com/en-us/investor/dividends-and-stock-history) [issuer workbook](https://cdn-dynmedia-1.microsoft.com/is/content/microsoftcorp/Microsofts-Dividend-History) | 16 | Amount, ex-date, announcement, record and payable dates |
| USD/EUR | [Board of Governors H.10](https://www.federalreserve.gov/releases/h10/hist/dat00_eu.htm) | 1,000 | Noon New York USD per EUR buying rate; not a closing executable spot quote |
| Three-month Treasury yield | [Board of Governors H.15 package](https://www.federalreserve.gov/datadownload/Choose.aspx?rel=H15) | 998 | Constant-maturity investment-basis annual percent; `RIFLGFCM03_N.B` |

All series begin January 3, 2022 and end December 31, 2025. There are 995 dates with observations in all three price/rate series. Individual source calendars remain separate. Missing source weekdays—43 FX and 45 rate observations—are recorded; the normalizer neither interpolates nor carries them forward. Any workload using the previous available observation must identify that convention in its own metadata. A daily observation's calendar date does not imply it was published before a simulated trade on that date.

## Price and distribution treatment

The normalizer uses Yahoo's `quote.close`; it never reads `adjclose`. Yahoo describes adjusted close as including split and dividend adjustments in its [adjusted-close documentation](https://help.yahoo.com/kb/SLN28256.html). Combining that field with separately booked dividends would risk counting distributions twice. The chosen MSFT window contains no split events, and the normalizer fails if one appears. It verifies that all raw close floats lie within $0.0001 of the cent-rounded value selected for exact-decimal accounting.

All 16 chart dividend ex-dates and amounts match the issuer's independently downloaded workbook exactly. The issuer file supplies payable dates as well. This validates those source records; it does not mean a generated workload necessarily books these actual dividends. The workload manifest must say which observations it consumes and which distributions, trades, settlement dates, corporate actions and derivatives it synthesizes. If the MSFT path is applied to synthetic equity IDs, those remain artificial securities sharing a stress path, not observed prices of different issuers.

Treasury yields provide a historical rate regime. They are not Treasury-bill discount quotations, SOFR fixings, executable bond prices or a discount curve for forward/swap valuation. A synthetic contract using them needs an explicit conversion or calibration rule. No such conversion is performed in the data normalizer.

## Holdings concentration templates

[`holdings-templates.json`](../data/historical-research/holdings-templates.json) references the already frozen Berkshire 2025 Q3 13F and iShares IVV November 27, 2026 holdings files, retaining their original source and hash. These can calibrate concentration and breadth. The snapshots are not historical holdings for 2022–2025 and do not reveal trade dates, turnover, tax lots, cash balances, short books or derivative exposures. A benchmark using those weights must describe itself as hindsight concentration calibration, rather than a backtest of Berkshire or IVV.

## Reproduction and observed source terms

Run `python3 data/historical-research/normalize.py` from the project root. This uses only Python's standard library and the frozen raw files. It performs schema/unit checks, date and positive-value checks, independent dividend agreement and source hashing, then regenerates normalized JSON and the manifest. No network access or accounting-engine imports are required. A future download should be saved as a new snapshot; changing vendor data must not silently replace a measured input hash.

The [Federal Reserve Board disclaimer](https://www.federalreserve.gov/disclaimer.htm) states that Board website information is public domain unless otherwise indicated. No contrary notice was observed for the two selected series. Attribution is retained. Public access to Yahoo, Microsoft, SEC or issuer files does not establish unrestricted redistribution rights; no open-data license is asserted for those inputs.

An initial FRED download was excluded after review of its [current terms](https://fred.stlouisfed.org/legal/), which include restrictions on use in software/AI development. The normalized series come directly from the Board's independent public-domain sources. `raw/excluded/` retains the exploratory FRED responses and empty date-filtered Board downloads solely as provenance; the normalizer does not read them. Direct Treasury annual endpoints returned 404, and date-filtered Board package requests returned empty 200 responses; the successful full Board package was filtered locally to the desired years.
