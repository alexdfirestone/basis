# Public seed data and workload assumptions

## Downloaded and used

The generator defaults to Berkshire Hathaway's SEC Form 13F information table for **2025-09-30**, filed November 14, 2025. The complete downloaded XML is retained in `data/raw/berkshire-2025q3-13f.xml`; `data/berkshire-2025q3-seed.json` aggregates 41 security identifiers and reported values. Repeated manager rows are combined by CUSIP; option and principal-amount rows are excluded by the parser. CUSIPs remain strings, preserving leading zeroes.

- Source: https://www.sec.gov/Archives/edgar/data/1067983/000119312525282901/46994.xml
- Filing context: https://www.sec.gov/Archives/edgar/data/1067983/000119312525282901/0001193125-25-282901-index.html
- Retrieval: 2026-11-29, complete file, 57,870 bytes.
- SHA-256: `f4d920922845d288143468bdd93a3b262a443112297f54742ac26ff15ca40f9e`.
- Values are dollars for this filing, not thousands. `parse13F` requires an explicit multiplier of 1000 for older $000-format filings.

The downloaded XML is actual reported data. Every generated trade, price, cash flow, portfolio identifier, and synthetic bond is simulated. This is not a reconstruction of Berkshire's trading history. 13F does not expose transaction timing, all asset classes, tax lots, cash, or complete firm books. Berkshire is used as a concentrated equity example, not claimed to represent a particular buy-side ranking.

## Downloaded secondary comparison source

`data/raw/ivv-2026-11-27.csv` contains the full publicly downloadable iShares Core S&P 500 ETF holdings snapshot dated November 27, 2026. `data/ivv-2026-11-27-seed.json` normalizes its **505 equity holdings**, excluding four cash/derivative rows. Source and hash are retained in `data/provenance.json`. Set `seedPath: 'data/ivv-2026-11-27-seed.json'` in generator options to compare this broad-equity shape against the concentrated Berkshire seed. The largest equity represents roughly 8.32% of the parsed equity total.

The newer IVV snapshot is used only as an alternative distribution shape for synthetic workloads; applying its shape to the fixed 2025 simulation dates is not a historically point-in-time investment backtest.

- Source: https://www.ishares.com/us/products/239726/ishares-core-s-p-500-etf/latest-holdings.csv
- Product: https://www.ishares.com/us/products/239726/ishares-core-sp-500-etf
- The older AJAX endpoint returned HTML, which was rejected as a CSV; the download link exposed by the product page yielded the retained CSV.

These data are public-access sources, not an assertion that third-party data have an open-source redistribution license. The application's code license does not license the source datasets. Review SEC and issuer terms before republishing downloads or operating a commercial data service. SEC structured extracts may contain filer or extraction errors; they are seeds, not accounting truth.

## Additional verified sources for expansion

- SEC bulk 13F datasets: https://www.sec.gov/data-research/sec-markets-data/form-13f-data-sets — quarterly structured filing extracts, useful for selecting many institutional concentration patterns. Not downloaded yet.
- SEC N-PORT datasets: https://www.sec.gov/data-research/sec-markets-data/form-n-port-data-sets — public fund portfolio disclosures spanning more asset classes, useful for bond and mixed-fund structure. Not downloaded yet.

No real custodian transaction feed has been obtained. Custodian schema examples and actual anonymized trade/reconciliation feeds remain future inputs. Do not label the synthetic transactions as custodian data.

## Generator contract

`generateEvents({transactions, portfolios, instruments, seed, bondFraction, seedPath})` is a streaming iterable. `transactions` counts BUY/SELL events only. Each receives one explicit settlement event; each portfolio receives one initial funding event. Total events = `2 * transactions + portfolios`.

The generator uses a seeded PRNG, bounded long-only quantities, conservative initial cash, synthetic prices and fees, and source-weighted equity popularity. Larger universes replicate concentration patterns across **synthetic** instrument IDs. Every requested instrument receives one initial trade if trade count is at least instrument count. Trading cycles across portfolios to avoid starving portfolios of activity. The subsequent equity selection is concentrated; bond selection is uniform. Turnover, correlations, institution-specific operations and realistic broker activity are not empirically calibrated in this first version.

Trades run across October–December 2025, with next-weekday settlement and a December 31 as-of date. The calendar omits weekends but is **not** an exchange holiday calendar. Seed reporting date and simulation period are deliberately fixed for reproducibility. Bonds start July 1, 2025 and have semiannual coupons, so no coupon boundary occurs inside the simulation window; accrual is exercised. Income lifecycle cases are covered by accounting fixtures rather than claimed to be represented by this throughput workload.

Streaming memory holds instruments, touched position quantities, and one day's pending settlements. It does not retain all generated events. `generateDataset` materializes events and should be used only for small fixtures/API demonstrations.

## Scale profiles are hypotheses

| Profile | Trades | Portfolios | Instrument universe |
|---|---:|---:|---:|
| Development | 10,000 | 10 | 100 |
| Smaller institutional | 1,000,000 | 100 | 10,000 |
| Large diversified | 10,000,000 | 1,000 | 100,000 |

These test points are not estimates of actual top-50 or top-1000 firms. AUM rank cannot determine transaction volume. Keep instrument universe, active holdings, portfolio count, lot count, turnover, corrections, query concurrency, and trade count as independent dimensions.

The expanded [workload library](workload-design.md) implements eight distinct shapes at three sizes through `src/data/workloads.ts`. It adds overlapping account models, uneven activity, fractional shares, multi-year acquisitions, staggered coupons, dividends, explicit subscriptions/withdrawals, and pending year-end settlements. It uses the same saved public equity seeds, with sources and assumptions recorded in `data/workload-evidence.json`. The original generator described above remains the fixed input for earlier comparisons. The new library measures observed activity and actual holdings separately from configured universe sizes.
