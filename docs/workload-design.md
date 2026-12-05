# Workload shapes and their evidence

The workload library separates **size** from **shape**. A million purchases spread over unrelated positions tests different code paths from a million changes to a few deep lot inventories. Portfolio count, registered instruments, active holdings, lot depth, sale frequency, income dates and reporting cutoffs are therefore measured separately and varied across cases. Controlled sweeps change one configuration setting at a time; the resulting active book can still change on several observed dimensions.

Public holdings ground the equity distributions. Primary descriptions of account management, coupons and reporting support the operational patterns. **Every account count, trade count, sale probability, price, cash flow and event-arrival distribution is a test hypothesis.** The profiles do not estimate the operating volumes of a named firm or a top-50/top-1000 ranking. Machine-readable provenance, computed concentration facts and design assumptions are in [workload-evidence.json](../data/workload-evidence.json).

## What the public data actually support

The retained Berkshire 2025-Q3 13F seed contains 41 aggregated security identifiers. The retained IVV November 27, 2026 seed contains 505 equity holdings after the parser's exclusions. Their normalized weights give substantially different concentration patterns:

| Retained seed | Securities | Largest weight | Top five | Top ten | Effective number of names |
|---|---:|---:|---:|---:|---:|
| Berkshire 2025-Q3 | 41 | 22.69% | 69.50% | 86.69% | 8.23 |
| IVV 2026-11-27 equities | 505 | 8.32% | 26.46% | 36.65% | 48.62 |

Effective names is `1 / sum(normalizedWeight²)`. These figures are computed from the saved seeds, whose hashes are recorded in the evidence JSON. They describe the source distributions, not the generated portfolio's final NAV weights. Broad universes replicate source patterns into explicitly synthetic instrument IDs. The later IVV snapshot is used as a distribution shape in the fixed simulation period; this is not a point-in-time investment backtest. See [source files, dates and parser scope](data-sources.md).

The [SEC's Form 13F FAQ, questions 8 and 8b](https://www.sec.gov/rules-regulations/staff-guidance/frequently-asked-questions-about-form-13f) describes quarter-end security positions and values reported on trade date. That supports concentration seeds and a useful unsettled-position test. It does not supply trade timing, lot histories, cash flows or a complete multi-asset book.

[Vanguard's direct-indexing description](https://advisors.vanguard.com/investments/personalized-indexing) describes individual-security ownership in separately managed accounts, customization, daily scanning and on-demand reporting. [Schwab also describes separately monitored accounts and security-level customization](https://www.schwab.com/direct-indexing). These support a many-account shape with overlapping models and distinct lots. Daily monitoring does not mean that every account trades daily; our activity counts are generated assumptions. The workload does not implement wash-sale or tax-loss-harvesting law.

[TreasuryDirect describes fixed semiannual interest](https://www.treasurydirect.gov/marketable-securities/treasury-bonds/), which supports exercising recurring coupon cash flows. The generated bonds remain synthetic plain fixed-rate securities under the engine's stated day-count conventions. Their terms, maturity distribution and portfolio mix are not asserted to reproduce Treasury instruments or an actual bond fund.

The [index provider's June 2025 discussion](https://www.spglobal.com/spdji/en/blog/article/quarterly-changes-may-not-be-constant/) distinguishes scheduled S&P quarterly updates from off-cycle constituent changes. This motivates clustered activity tests. S&P's cited schedule is the third Friday of the quarter-ending month, so our **quarter-end burst is an operations stress scenario**, not an S&P rebalance replay. Neither the burst percentage nor the trade count comes from the source.

The [SEC's T+1 FAQ](https://www.sec.gov/exams/educationhelpguidesfaqs/t1-faq) motivates separate trade and settlement events and also identifies exceptions. A generator's next-weekday convention is an explicit calendar approximation, not a universal settlement rule, exchange-holiday model or regulatory-conformance test.

## Eight workload families

| Shape | Main distinction | Accounting/report work exposed |
|---|---|---|
| `concentrated-active` | Fewer securities per book, unequal books, concentrated subsequent instrument selection | Repeated position updates, partial disposals, concentrated holdings and lot reports |
| `broad-index` | Hundreds of holdings per book and substantial overlap among model portfolios | Broad valuations, consolidation, holdings output size and low post-opening sale activity |
| `sma-many-accounts` | Many small independent books sharing a security universe | Account partition overhead, fractional quantities, repeated holdings and performance reports |
| `high-turnover` | Repeated buys and sells in a smaller live inventory | Realized P&L, settlement processing, disposal histories and lot-selection cost |
| `bond-income-ladder` | Plain bonds with regular staggered coupon calendars | Purchased accrued interest, received income allocation, current accrual and populated income reports |
| `mixed-balanced` | Equity and bond positions within the same portfolios | Cross-asset valuation, dividends plus coupons, consolidation and cash-flow-sensitive reporting |
| `deep-tax-lots` | Repeated acquisitions into very few positions | Deep open-lot inventories, partial-lot residuals and disposal-method comparisons |
| `quarter-end-burst` | Activity clustered near the reporting cutoff | Event peaks, outstanding settlements, receivable/payable balances and trade-date holdings |

High-turnover and deep-lot profiles are deliberately adversarial shapes. They are not calibrated models of a hedge fund, market maker or actual client book. Mixed-balanced describes asset-class participation; it does not promise an achieved 60/40 NAV allocation unless that allocation is independently measured.

History length is another deliberate axis. Deep lots run from January 3, 2023; SMAs from January 2, 2024; high turnover from October 1, 2025; the remaining families from January 2, 2025. All end at December 31, 2025. The bond generator varies semiannual calendars across six anchor months and two anchor days, with distant maturities that avoid unsupported redemption during the test horizon.

Opening cash covers the planned acquisitions plus a buffer. Later cash shortfalls create explicit simulated liquidity subscriptions, and selected profiles also include periodic contributions and withdrawals. These cash flows must be visible to the accounting and return calculations. Their timing and amounts are generation rules, not observed capital-call behavior at a real firm.

## Size grid

Cells show **BUY/SELL trades / portfolios / registered instrument universe / target holdings per book**. Opening acquisitions consume part of the trade budget. Funding, settlements, dividends and coupons are additional events. Actual touched instruments, live positions and lot counts must be read from the run's observations rather than inferred from the registered universe.

| Shape | Small | Medium | Large |
|---|---|---|---|
| Concentrated active | 10,000 / 8 / 80 / 20 | 100,000 / 40 / 200 / 25 | 1,000,000 / 200 / 1,000 / 30 |
| Broad index | 10,000 / 4 / 505 / 505 | 100,000 / 40 / 1,010 / 505 | 1,000,000 / 200 / 5,050 / 505 |
| Many SMAs | 10,000 / 200 / 150 / 20 | 100,000 / 2,000 / 300 / 20 | 1,000,000 / 20,000 / 1,000 / 20 |
| High turnover | 10,000 / 8 / 50 / 8 | 100,000 / 40 / 200 / 10 | 1,000,000 / 200 / 500 / 12 |
| Bond income ladder | 10,000 / 8 / 120 / 30 | 100,000 / 50 / 1,000 / 80 | 500,000 / 200 / 5,000 / 100 |
| Mixed balanced | 10,000 / 10 / 150 / 30 | 100,000 / 100 / 1,500 / 60 | 1,000,000 / 500 / 10,000 / 100 |
| Deep tax lots | 10,000 / 2 / 8 / 4 | 100,000 / 4 / 16 / 4 | 500,000 / 10 / 40 / 4 |
| Quarter-end burst | 10,000 / 20 / 200 / 30 | 100,000 / 200 / 2,000 / 40 | 1,000,000 / 1,000 / 10,000 / 60 |

The TypeScript catalog is authoritative for runtime values and explicit overrides. Broad-index universes above 505 contain replicated broad-equity models, not a claim that IVV owns thousands of equities. Several profiles deliberately vary actual book size below the target. Deep-lot large runs under expensive disposal methods are separate capacity experiments, not a prerequisite for quick correctness checks.

## Evidence that a shape was exercised

A profile label is not proof of its contents. The evaluation should record and validate observations that would detect accidental degeneration into an easier workload:

| Family | Required evidence | Misleading shortcut to detect |
|---|---|---|
| All | Configured and active portfolios/instruments; opening versus subsequent trade counts; event counts by type; deterministic input hash; final holdings and lot counts | Registering a large universe but touching only a few names without reporting that difference |
| Concentrated active | Instrument activity concentration after opening; per-book holdings distribution; partial-sales count | Uniform random selection despite a concentrated seed label |
| Broad index | Populated broad books, shared-model overlap and subsequent sale fraction | Counting initial purchases as evidence of ongoing turnover |
| Many SMAs | Active account count, holdings/lot depth distribution and fractional-quantity events | Thousands of funded but otherwise empty accounts |
| High turnover | A substantial realized sell fraction after opening, gross trade counts/notional and disposal rows | Requesting a high sale probability while most attempted sales become buys |
| Bond income ladder | Bond positions, multiple coupon dates where scheduled, received coupon events and income-lot rows | Measuring accrued interest without crossing any coupon boundary |
| Mixed balanced | Both asset classes in the same books, dividend/coupon events and mixed holdings reconciliation | Separate pure-equity and pure-bond books called a mixed-portfolio test |
| Deep tax lots | Open lots per active position, maximum depth, acquisition dates and partial disposal residuals | High trade counts that repeatedly close every position and leave shallow inventories |
| Quarter-end burst | Concentration of subsequent trades in the final window; peak/median daily activity; expected and actual unsettled trades | A burst configured in metadata but absent from actual event timestamps |

Suggested bands such as a post-opening sell share above 35% for high-turnover or more than half of subsequent trades in the burst window are **design checks**, not empirical industry facts. The executable checks should use the generator's stated contract and account for deliberately small overrides. Reports should always preserve the raw observed fractions so a change in threshold cannot hide a change in workload.

Economic admission remains separate from shape admission: lot quantities reconcile to positions; holdings reconcile to accounting; received income and disposal/basis records remain immutable; NAV bridges include cash and outstanding settlement balances; historical cutoffs and corrections are tested separately. A nonempty expected pending-trade balance at the reporting date is valid. The grader must compare it with the expected balance rather than unconditionally demanding that every generated trade has settled.

## Reading performance results

Compare first observed report calls separately from warmed batches. Record returned row counts: an empty income or disposal getter cannot demonstrate populated report throughput. The same event stream and report requests must reach both implementations. Keep generation, accounting, report calculation, serialization and persisted API timing boundaries explicit.

Use several seeds for smaller correctness cases and fresh process repetitions for performance. Hold one or more seeds out of optimization decisions. Large points reveal capacity and memory behavior; an unreplicated large run is a descriptive observation, not a tail-latency estimate. Preserve failed cases, source hashes and configuration so the next research round can reproduce them.

The library stays within the documented long-only USD equity and regular fixed-bond foundation. Later corp-action, FX, derivative, amortization, business-calendar and real custodian reconciliations need additional economic specifications and reference data before they become valid benchmark families.
