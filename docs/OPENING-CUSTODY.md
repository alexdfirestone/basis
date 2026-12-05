# Opening custody statements

`OPENING_CUSTODY` imports the first closing statement for a portfolio. Its effective date is the statement close. Every subsequent economic event in that portfolio must have a strictly later effective date, including revised events. Its recorded timestamp determines when the statement becomes available to historical queries. The current import supports settled USD cash and open long lots of plain USD equities, funds and fixed-coupon bonds. A statement with unsettled trades, outstanding distributions or a specialized security profile needs a different opening contract.

The event includes a statement source reference. Each lot supplies its own source reference, instrument and lot IDs, acquisition date, original and remaining quantity, and original and remaining clean carrying basis. The engine orders lots by acquisition date and retains statement order for same-day acquisitions. Use source lot IDs when selecting specific lots. The journal debits cash, investment carrying basis and opening accrued interest, then credits opening equity. The book records no external flow or current income for the opening.

## Bond accrued interest

A bond lot supplies two amounts in USD. `originalAccruedCost` records the interest paid to the seller at the historical acquisition. `accruedCost` records the entire unpaid interest carried on the opening statement, including interest earned before the statement close. Supply an explicit zero where appropriate. The opening entry uses the latter amount as the carried receivable. The existing ledger account for this balance is `purchased_accrued_interest`.

For example, a lot acquired on a coupon date can have original acquisition interest of USD 0 and an opening accrued balance of USD 151.65. A subsequent USD 300 coupon increases settled cash by USD 300, clears USD 151.65 from the carried receivable and recognizes USD 148.35 of post-opening income. The lot retains its original acquisition amount. Historical valuation of plain bonds in opening-custody books rounds each position’s closing accrued receivable to USD cents using round-half-up before NAV and return calculations.

## Fees and dated distributions

The engine tracks acquisition fees separately from clean investment cost. For opening-custody books, HIFO ranks remaining clean cost plus remaining acquisition fees per unit. The custody report includes remaining acquisition fees in lot basis and subtracts allocated acquisition and sale fees when calculating net realized gain.

`EQUITY_DIVIDEND_EX` fixes the dividend receivable and income on prior-close holdings before ordinary same-day trades. `EQUITY_DIVIDEND_PAYMENT` references that declaration and transfers the claim to cash on its pay date. Fund distribution declarations and payments use the existing fund lifecycle. When a statement separately records a reinvestment purchase, its cash payment and purchase retain separate event identities.
