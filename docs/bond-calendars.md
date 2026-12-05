# Fixed-rate bond calendars and day counts

A bond can supply `schedule` with an end-of-month roll, a stub convention and a business-day adjustment. Each generated period retains its contractual accrual start and end, its cash payment date and its nominal reference periods. All dates are Gregorian UTC date strings. The schedule supports annual, semiannual, quarterly and monthly coupons over at most 1,200 calendar months.

| Contract term | Behavior |
| --- | --- |
| `stub` | `NONE` requires a regular schedule. `SHORT_FIRST` and `LONG_FIRST` roll backwards from maturity. `SHORT_LAST` and `LONG_LAST` roll forwards from issue. A long stub absorbs one adjacent regular period. |
| `endOfMonth` | Defaults to whether the anchor is the last day of its month. An explicit true requires a month-end anchor. A false value uses the anchor's day of month, clipped in shorter months. |
| `businessDayConvention` | Defaults to `UNADJUSTED`. `FOLLOWING` seeks the next business day. `PRECEDING` seeks the preceding business day. `MODIFIED_FOLLOWING` reverses if the following adjustment would change the calendar month. A business day stays fixed under all four conventions. |
| `calendar` | A caller-supplied `id`, inclusive `validFrom` and `validThrough`, explicit ISO `holidays`, and `weekendDays` numbered Sunday 0 through Saturday 6. A roll requires an explicit calendar. A supplied calendar must cover the contract and all visited adjustment dates. |

The calendar engine returns frozen periods and reference intervals. The accounting engine copies the supplied calendar when it admits a bond. Calendar lookup uses the supplied data regardless of currency. The reference dataset contains bounded England and Wales calendars and source observations. [Source data](../data/global-reference/normalized/global-reference.json)

| Day count | Fraction |
| --- | --- |
| `ACT/360` | Actual elapsed days divided by 360. |
| `ACT/365F`, `ACT/365` | Actual elapsed days divided by 365, including in leap years. |
| `ACT/ACT ISDA` | Sum of each calendar year's elapsed days divided by its length, with start included and end excluded. |
| `ACT/ACT ICMA` | Sum of each nominal coupon interval's overlapping elapsed days divided by its actual length times coupon frequency. Stubs retain the adjacent hypothetical regular dates needed for the calculation. |
| `30U/360`, `30/360` | US bond basis with the February month-end rule. The start day becomes 30 on a 31st or the last day of February. An ending 31st becomes 30 when the adjusted start day is 30. The last day of February becomes 30 at the end when both endpoints are the last day of February. |
| `30E/360` | European bond basis replaces a day of 31 at either end by 30. February retains its actual day number. |

Direct ICMA calculations take a frequency and contiguous regular reference periods covering the requested interval. The library validates the frequency, roll and coverage. It calculates rational numerators and denominators with integers and multiplies by quantity, face and rate before the final division. [Convention reference](https://strata.opengamma.io/day_counts/)

## Coupon cash and ownership

Legacy bonds that omit `schedule` and use `ACT/365` or `30/360` pay quantity × face × rate ÷ frequency. Supplying a schedule or selecting a new day-count name opts into coupons of quantity × face × rate × the contractual period fraction. A regular ACT/ACT ICMA coupon therefore pays the annual amount divided by frequency, including in leap years. Gross coupon checking uses the instrument currency's invoice rounding.

The ledger requires prior-close owners to receive the coupon before a payment-date trade. A delayed coupon remains in accrued income through the day before payment. If the next accrual period has already begun, the holder also earns interest in that period. On the actual payment date, the ledger requires a coupon event, retains the new period's earned accrual, and releases the prior purchased interest. A delayed final coupon stops earning at contractual maturity, and principal redemption and final coupon cash both occur on the final adjusted payment date. Trades spanning a future coupon or touching the interval from accrual end through the day before a deferred payment reject because entitlement transfer across that interval requires a separate record-date policy.

Independent schedule calculations support payment dates before accrual end. Fixed-rate bond accounting currently rejects a schedule with any such payment. Admitting these contracts requires tracking the unearned amount after early cash receipt, including residual balances after final principal redemption.

The daily ledger and lot witness values a monthly ACT/360 instrument at one currency unit of interest per day across weekend coupon and maturity deferrals. It checks cash, income, NAV, prior ownership and reconciliation before and after payment. [Ledger and calendar tests](../test/calendar-day-count.test.ts)
