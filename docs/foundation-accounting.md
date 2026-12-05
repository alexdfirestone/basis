# Bond redemption, cash tenders and reconciliation evidence

This foundation pass extends supported accounting within the existing TypeScript ledger. The event source remains immutable; corrections use `supersedes` and historical knowledge cutoffs. Lot-cost accounting does not imply jurisdiction-specific tax treatment.

## Fixed-rate bonds

`BOND_REDEEM` carries an instrument ID and is accepted only on the contractual maturity date for an open fixed-rate bond holding. Principal is redeemed at face value for all remaining lots. For a positive coupon rate, record the final scheduled `COUPON` first, including a zero cash coupon when the specified rounding policy rounds the contractual amount to zero. A strictly zero coupon rate needs no coupon event.

Coupon cash is split between recovery of purchased accrued interest and earned income. Redemption separately realizes the difference between face proceeds and remaining clean basis. Acquisition fees retain the platform's expensed-fee policy. Disposal rows preserve acquisition information, remaining quantities/basis and allocated proceeds; position, lot, journal and NAV totals reconcile.

Trades on a coupon date are ex coupon after prior-close holdings receive the required payment. A book with no prior-close holding can open on that date without claiming the coupon. A trade whose settlement spans a later coupon boundary remains unsupported. This does not add stub schedules, ACT/ACT, premium amortization, business calendars, calls or defaults.

## Equity cash tender

`EQUITY_CASH_TENDER` carries `instrumentId` and a positive decimal-string `cashPerShare`. It represents a fully accepted cash-only tender of the portfolio's entire open position, with immediate cash payment. Each remaining lot receives allocated proceeds and realizes gain/loss against its book basis. Corporate-action ancestry is retained where available.

The event does not imply security-wide delisting. Partial elections, mixed stock/cash merger consideration and automatic fractional-share cash settlement remain unsupported. Pledged collateral cannot be tendered. Existing trade cash settlement obligations survive the action; closing a position does not erase its unpaid purchase or sale settlement.

## Validation and reference boundaries

The [external reference archive](reference-data.md) records broker-published samples and issuer examples. A field printed in an external document is separate evidence from a reconstructed opening transaction or an independently generated daily scenario. Missing daily prices, lot acquisition histories or flows remain missing; the reference suite does not label a reconstructed sample as an observed complete custodian book.

Independent rational/integer expectations exercise daily cash, holdings, lots, income, NAV and returns. Adversarial cases include invalid fields, generated lot-ID collisions, coupon boundaries, old/corrected corporate actions, roundoff, failed writes and reopened history. Every found defect remains reproducible in the campaign archive, and the full admission gate must pass before performance measurements.

See the [campaign protocol](../artifacts/foundation-reconciliation-20261201/PROTOCOL.md). The loop provides bounded tested evidence, not exhaustive verification of all possible financial sequences.
