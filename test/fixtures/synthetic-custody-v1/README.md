# Synthetic USD custody reference book

Four model portfolios share the same trades, independent cash movements, corporate actions and daily marks. Each has a different tax-lot election. The opening snapshot is the December 31, 2024 close. January 1 through March 31, 2025 provide 90 consecutive closing observations per method, including weekends. All inputs and observations are synthetic. The generator has no production imports or external data dependencies.

## Reproduce

From this directory with Node 24, run `node generate.ts`. To write a separate copy, run `node generate.ts /tmp/synthetic-book-repro` and compare it with `diff -qr data /tmp/synthetic-book-repro`. The manifest records the SHA-256 of each input/output file and the generator. The generator defines the raw scenario and emits the expected observations in the same run. Editing an emitted input file alone does not change the generator's scenario.

## Files and units

| File | Contents |
|---|---|
| instruments.json | IDs, currency, units, bond schedule and coupon |
| opening.json | Settled cash, outstanding accrual and dated opening lots with original total basis |
| activity.json | Shared dated events in economic processing order, trade fees, explicit settlements and specific-lot elections |
| prices.csv | Opening and daily clean closing marks in cents per share or per $100 face |
| daily.csv | One row per date and method for cash, receivables, payables, income, fees, P&L, NAV and returns |
| holdings.csv | Asset quantities, remaining basis and clean values at each close |
| lots.csv | Every positive remaining lot with acquisition date, quantity and remaining total basis |
| disposals.csv | One row per lot consumed, with quantity, net proceeds, relieved basis and realized P&L |
| expected.json | The same four observation tables in machine-readable form |
| manifest.json | Row counts, scenario scope, provenance and checksums |

All activity amounts, fees and trade prices are in integer USD cents. Bond quantity is USD face. Dividend and fund distribution entitlement rates are cents per share. Numeric strings in expected.json preserve exact values. Daily and linked TWR are decimal fractions rounded half away from zero to 12 fractional places. For example, 0.010000000000 is 1%. Identifiers date and method join daily observations to positions and lots.

## Valuation and income

- The opening clean market values for equity, fund and bond are $12,600, $2,000 and $10,000. Cash of $20,000 and $151.65 of accrued bond interest give opening accrual NAV of $44,751.65.
- The equity mark is 10,500 + 8d cents per share before February 3 and half that expression afterward, where d counts calendar days after December 31. The fund has a constant synthetic mark of $20 per share for all 91 marks, including the opening close. The clean bond mark is 10,000 + 2d cents per $100 face. Marks and trade execution prices are separate inputs.
- Positions and basis change on trade date. Net sale proceeds become a positive receivable. Purchases including fees become a positive payable. At the start of the specified settlement date, the outstanding amount transfers to settled cash. The January 10 sale settles January 14 across a weekend. The reinvestment purchase settles on its trade date.
- Trade-date cash equals settled cash plus trade receivables less trade payables. Ex-accrual NAV equals trade-date cash plus clean market values. Accrual NAV adds the outstanding equity dividend, fund distribution and bond interest. Quantities, receivables, balances and valuations are closing amounts.
- The January 22 equity entitlement uses the 75 shares then held. Payment on February 5 releases $75 to settled cash. The February 3 two-for-one split doubles open equity quantities and preserves lot acquisition dates and total bases.
- The February 18 fund entitlement is $20 on 100 shares. Payment on February 25 and an explicit $20 purchase that day create one new share. The payment is counted as income once. The purchase adds cost basis and uses the distributed cash. Its $20 execution price equals the day's closing mark.
- The $10,000 face bond pays $300 per semiannual coupon. Interest is $300 multiplied by actual days elapsed since September 30 divided by 182, rounded to cents at each close. March 31 pays $300 and resets accrued interest to zero. Paid-to-date columns start at zero. Period earned income equals cash income paid plus outstanding income accruals less the opening $151.65 accrual. Daily earned income is the change in period earned income.
- External cash flows occur at the start of the day. Including fees and accruals, the daily return factor equals closing accrual NAV divided by the sum of previous closing accrual NAV and today's signed external flow. Linked TWR multiplies exact daily factors from January 1 and subtracts one. Only the displayed rates are rounded.

## Lot elections

FIFO selects oldest acquisition first and LIFO selects newest. HIFO ranks remaining unit basis by exact cross multiplication and selects the highest, breaking ties by oldest acquisition. Specific identification consumes the ordered quantities in activity.json. Each method relieves a partial lot proportionally to its remaining basis, rounding to cents half away from zero. Consuming its final units relieves its full remaining basis. Buy fees enter lot basis and sell fees reduce proceeds. Net sale proceeds divide exactly across units for both sales. Equity disposal methods change the split between realized and unrealized gains while preserving portfolio economics. Payable/receivable scheduling and the corpus are scoped to these explicit events. The inputs contain no losses carried in, tax liability, withholding, wash-sale adjustments, or prior-period realized gains.

This book supplies controlled examples for consumer comparisons. Matching it establishes agreement on these synthetic events and conventions. External custodian reconciliation requires independently sourced statements or observations.
