# Independent review of synthetic custody book v01

The fixed scenario passes the independent arithmetic review. This is validation of the synthetic reference observations, not production-engine qualification or external custodian reconciliation.

Run `python check_independent.py` from this directory. The checker imports neither the TypeScript generator nor production code. It calculates expected daily states with closed-form equations, tax-lot states from manually derived allocation maps, and linked returns with exact rational arithmetic. Only displayed return values are rounded to 12 decimal places.

The run passed 12,171 assertions covering every one of the 360 daily rows, 1,080 holding rows, 1,934 daily dated-lot rows and 14 disposal rows. Lot comparisons include quantity, remaining basis, acquisition date, and missing/extra/duplicate identities. All four methods have identical daily economic NAV, cash, income and returns while realized gains and remaining basis differ.

Independent anchors in dollars:

| Observation | Expected |
|---|---:|
| Opening accrual NAV | 44,751.65 |
| Opening bond accrual: 300 × 92 / 182, rounded | 151.65 |
| January 1 closing NAV | 44,764.90 |
| January 10 settled cash / unsettled sale proceeds | 20,000.00 / 4,945.50 |
| January 10 closing NAV | 45,068.63 |
| January 22 equity dividend entitlement, retained through split | 75.00 |
| February 18 fund entitlement, paid and reinvested February 25 | 20.00 |
| March 31 settled cash | 29,666.00 |
| March 31 closing accrual NAV | 50,000.50 |
| Period earned income, excluding opening accrual | 243.35 |
| Total period cash income receipts | 395.00 |
| Linked period TWR | 2.6046911439% |

The final equity quantity is 145 for every method. Method-dependent tax-lot outcomes are:

| Method | Remaining equity basis | Cumulative realized gain | Equity unrealized gain |
|---|---:|---:|---:|
| FIFO | 7,602.00 | 693.00 | 532.50 |
| LIFO | 7,450.00 | 541.00 | 684.50 |
| HIFO | 6,650.00 | -259.00 | 1,484.50 |
| SPECIFIC | 7,875.50 | 966.50 | 259.00 |

Each method's equity realized plus unrealized gain is 1,225.50. Opening equity unrealized gain was 400.00. Period NAV change less net external contributions is 1,248.85: equity price/trade gain 825.50, equity income 75.00, bond clean-price gain 180.00, bond earned income 148.35, and fund income 20.00. Reinvesting the fund distribution at the constant 20.00 mark introduces no artificial mark gain. The fund ends with 101 shares and 2,020.00 basis/value.

The timing conventions are internally consistent: trade-date holdings and receivables/payables, explicit cash settlement dates, dividend entitlement before payment, basis-preserving split, and start-of-day external cash flows. Settlement itself transfers between assets/liabilities and cash; external flows are excluded from income and TWR. The bond coupon releases the full 300.00 while earned income includes only 148.35 after the opening accrued amount.

Scope remains deliberately narrow: USD, long-only integer quantities, one fixed coupon bond held at par original basis, explicit settlement dates, two equity sales, one split and two income entitlements. It does not validate premium amortization, discount accretion, withholding, wash sales, short positions, fractional quantity rounding, legal market calendars, arbitrary event combinations or the production import/report APIs. The generator is a fixed-scenario reference writer; its scheduling implementation should not be treated as a general custodian simulator without further tests.
