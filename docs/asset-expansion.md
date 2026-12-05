# Instrument expansion and historical performance

The expanded system uses the existing TypeScript ledger, SQLite event store, correction resolver and HTTP API. It is a single USD-base economic book with explicit cash-security lots and contract-opening provenance. Tax jurisdiction, settlement calendars and production certification are not implied.

## Implemented scope

| Family | Accounting supported | Deliberate boundary |
|---|---|---|
| Fixed-rate bond foundation | Regular coupons with purchased-accrual recovery; coupon-date trades after prior-close payment; final coupon and full par redemption with lot disposals | No stubs, ACT/ACT, premium amortization, calls/defaults, business calendars or settlement spanning a later coupon boundary |
| Fund shares | Prior-close ex-date entitlements, ordinary/capital-gain income, lot-level return of capital, excess gain, payment/reinvestment, correction-linked declarations | No withholding, due bills or jurisdiction-specific tax character |
| Discount debt | Explicit straight-line or effective-interest accretion, accrued-through-date reporting, partial security disposal, maturity cash | No premium amortization, calls, defaults or impairment |
| Equity actions | Splits/reverse splits, stock-only mergers and spin-offs, fractional shares retained, basis allocation and lot lineage; explicit whole-position cash-only tender | Mixed stock/cash merger consideration, partial tenders and automatic fractional-share cash settlement rejected |
| Futures | One long/short opening per portfolio/contract, daily cash variation margin, collateral posting/release, whole close, opening and settlement provenance | Partial closes, simultaneous opening lots, fees, physical delivery and cross-margining rejected |
| Foreign cash/spot | Currency units, weighted USD acquisition basis, realized FX on disposal, dated translation and settled spot | USD is the reporting base. Spot legs must have equal translated values. Supported foreign cash securities maintain local and USD lots. |
| FX forward | One zero-upfront deliverable deal, supplied signed USD clean PV, contractual two-currency delivery | No NDF, premium or early/partial termination |
| Floating-rate note | Par issue subscription, explicit ACT/365 periods and benchmark fixings, coupons, redemption | No secondary trading, premium/discount amortization or compounded overnight coupons |
| Listed option | Long European cash-settled call/put, whole contracts, premium lot, supplied marks, expiry underlying print | No short positions, early exercise, physical settlement or partial closing |
| Repo/reverse repo | Fixed-rate USD term financing, ACT/365 accrual, identified equity collateral, encumbrance and full repayment | No collateral substitution, margin calls or rehypothecation |
| Fixed/floating swap | One USD fixed-notional deal, explicit ACT/365 periods/fixings, signed clean PV, net coupon and final settlement | No curve construction, optionality, collateral discounting or early termination |

Instrument and event schemas are in `src/api/schemas.ts`. Every new lifecycle rejects irrelevant fields rather than silently discarding unsupported economics. All security disposals use the existing applicable FIFO/LIFO/HIFO/LOFO/specific/elected pooled policies. Single-deal contracts do not expose a meaningless disposal-method election.

Futures and zero-basis derivatives expose `contractPositions` alongside tax-lot reports. Those rows retain opening identifiers, signed quantity/value, income/P&L and settlement/collateral information. They are contract accounting records, not a claim about statutory tax basis. FRNs and options also have ordinary opening premium/principal lots and maturity/expiry disposal records.

The [foreign cash-security accounting profile](global-securities.md) defines the settlement, FX translation, lot and rounding rules for equities, bonds, fund shares and discount debt.

Foreign cash marks use `prices["FX:EUR"]` (USD per EUR), and similarly for other currencies. Instrument IDs beginning `FX:` are reserved and reject before registration, so adding a security cannot invalidate existing foreign cash books. Forward and swap marks are total signed clean USD PV for one deal; accrued coupon is separate. Repo value follows contractual principal and accrued interest. Market-price construction is outside accounting.

## Historical reports from the ledger

`POST /reports/ledger-history` reads immutable instruments, selected event revisions and book elections inside one SQLite read snapshot. Example body:

```json
{
  "checkpoints": [
    {"date":"2025-01-02","prices":{"E":"100","FX:EUR":"1.05"}},
    {"date":"2025-01-03","prices":{"E":"102","FX:EUR":"1.06"}}
  ],
  "flowTiming":"end-of-day",
  "portfolioIds":["P"],
  "knownAt":"2025-02-01T00:00:00Z"
}
```

The service derives NAV and capital flows, close-to-close TWR, realized/unrealized/income/accrual/fee contributions and wealth-linked return contributions. Component sums must reconcile; an unexplained monetary difference is an error. Prices and fixings are required inputs, not generated guesses. Missing marks, overdue coupons, unaccreted discount debt and unsupported flow ordering reject.

The opening close includes opening-day capital. Later external flows must follow all selected economic events on that day, and every flow date requires a closing checkpoint. This is an explicit end-of-day convention, not intraday return measurement. Fund payments, reinvestments, FX exchanges, coupons and margin movements are internal flows. An optional `xirrBracket:[lower,upper]` requests MWR from derived investor cash flows; amounts must survive the numeric solver conversion exactly.

This is accounting P&L attribution. Benchmark-relative Brinson-Fachler still requires supplied benchmark weights/returns through the existing endpoint.

## Research and admission

Run `npm test`, then `npm run validate:assets`. The latter binds evidence to source/build hashes and runs full regressions, exact 100% instrument-module line/branch/function coverage, seeded independent module checks, reviewed callback faults, the existing equity/bond complex corpus, and the expansion corpus twice in fresh processes. New event/lifecycle tests include invalid-field rejection, historical corrections, HTTP persistence/restart, batch rollback, collateral and fixing failures.

`src/validation/expansion-fixtures.ts` and `term-fixtures.ts` contain independently authored literal expectations. `expansion-generated.ts` varies size and calendar placement with exact integer arithmetic over those expectations. The generator explores bounded families; it does not discover arbitrary financial rules. Every saved corpus precedes its candidate evaluation. A pass applies only to declared scope and the tested revision.

Run `npm run benchmark:expansion -- --output artifacts/asset-expansion-research/new-run`. Fresh workers compare fused and separately generated report bundles only after exact financial/output checks. Report latency, CPU, whole-worker peak RAM, output bytes, event counts, portfolios, securities and open lots are recorded. These new fixtures are synthetic financial witnesses. They are not custodian reconciliation data or evidence of million-trade capacity.

The existing equity/bond retained-state optimization remains available for eligible legacy books. New lifecycles use canonical replay until separately proven safe for that optimization. Research keeps multiple latency/CPU/RAM Pareto choices; Boltzmann draws guide future parent selection and never override accounting failures.

All eight added instrument modules can enter the reviewed candidate loop, for example:

```sh
npm run build
node dist/src/research/cli.js compare dist/experiments/asset-expansion-candidates/fund-short-decimals.js --asset fund --reviewed --repeats 3 --model gpt-6.2-astra
node dist/src/research/cli.js prepare-next artifacts/research/MANIFEST.json --asset fund --iteration 1 --seed 42
```

Use a separate archive and loop directory per asset class. `loop ... --asset fund` binds its durable model requests and grader to that class and rejects changing the class on resume. The expansion grader freezes independent expected cases, times a cold 64-portfolio replay plus eight report bundles, then applies callback checks, literal/generated financial outcomes, complete reference-bundle comparisons and source/input mutation checks. Rejected candidate metrics are ineligible. Its RSS is fresh-worker high-water memory, not an allocation-only measurement. Larger workload/resource confirmation remains necessary before installing a candidate.
