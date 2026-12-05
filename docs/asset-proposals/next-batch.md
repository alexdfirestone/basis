# Acceptance figures for currency cash and term contracts

Each example uses a separate USD-base portfolio. The table amounts are USD unless a currency unit is shown. Cutoff rates quote USD for one unit of foreign currency. `prices` gives a mark at the requested valuation date. Contractual interest uses actual calendar days divided by 365. The figures below are independent calculations from the contract terms.

## Currency cash and spot FX

1. Deposit EUR 100 at 1.20 and EUR 50 at 1.50. The portfolio holds EUR 150 with USD 195 of contributed capital and USD 195 of carrying basis. At a cutoff rate of 1.40, cash and NAV are 210 and unrealized currency gain is 15.
2. Exchange EUR 60 for USD 84 at 1.40. The weighted-average basis released is 78. Cash holdings are USD 84 and EUR 90, the remaining foreign basis is 117, realized gain is 6 and unrealized gain is 9. NAV remains 210. External flow for this exchange is zero.
3. Withdraw EUR 30 at 1.50. Recognize an external outflow of 45 and a realized gain of 6 on basis of 39. USD cash is 84, EUR cash is 60, remaining basis is 78, total contributed capital is 150 and cumulative realized gain is 12. Marked at 1.50, cash and NAV are 174, including unrealized gain of 12. The ledger contains no other income or fees.
4. With EUR at 1.50 and GBP at 1.80, exchanging EUR 12 for GBP 10 leaves NAV unchanged. EUR remaining is 48 with basis 62.40. GBP cash and basis are 10 and 18. Cumulative realized gain increases to 14.40, leaving unrealized gain of 9.60. EUR 12 for GBP 11 at those rates rejects because the translated dealt amounts disagree. Missing FX for a nonzero currency balance rejects the valuation. A zero foreign balance requires no cutoff rate.

## Deliverable forward

Fund USD 1,000. On January 1, 2025, open a forward to deliver USD 120 and receive EUR 100 on March 15, 2025. At inception there is no cash transfer. A signed USD mark of −7 produces NAV 993. A subsequent mark of +4 produces NAV 1,004. At maturity, with EUR at 1.30, deliver USD 120 and receive EUR 100. USD cash is 880, EUR carrying basis is 130, and realized forward gain is 10. NAV is 1,010 at the delivery rate. With a later EUR cutoff rate of 1.25, NAV is 1,005, with 10 realized and −5 unrealized. A second delivery, partial settlement, or early maturity event rejects. The contract's closed value is zero even if an obsolete mark is present.

## Floating-rate note issued at par

Deposit USD 2,000 and subscribe on January 1, 2025, for ten notes of face 100. Periods end May 27 and October 20, 2025, each 146 days after the previous boundary. The spread is 0.01. Fix the first benchmark at 0.04 on January 1. Cash and clean cost are each 1,000. On March 15, 73 days have elapsed. A clean quote of 98 per 100 face gives clean market value 980, accrued interest 10, unrealized clean loss 20 and NAV 1,990.

The first coupon is 20. Following payment on May 27 cash is 1,020 and total recognized income is 20. Fix the next benchmark at 0.06 on May 27. The October 20 coupon is 28. Following its payment and redemption of principal, cash and NAV are 2,048 and recognized income is 48. Secondary transactions, duplicate fixings, missing fixings for accrued periods, an incorrect coupon confirmation, and redemption before the final coupon reject. A held note with an overdue coupon or redemption cannot produce a valid cutoff report.

## Long cash-settled European listed options

Deposit USD 2,000. Open two calls at a premium of 4 per underlying unit, strike 50 and multiplier 100. Premium paid and carrying basis are 800 each and remaining cash is 1,200. A premium mark of 5.50 gives value 1,100, unrealized gain 300 and NAV 2,300. Expiry with the underlying at 57 produces a cash receipt of 1,400, realized gain of 600 and final NAV of 2,600. In a fresh book with the same premiums, an expiry print of 47 settles for zero, realizes −800 and leaves NAV of 1,200. For two puts on the same terms, the print of 47 instead produces a receipt of 600 and realized loss of 200. Fractional contracts, a negative expiry print, early exercise, missing expiry print and a second expiry event reject.

## Fixed-term repo and reverse repo

The borrower owns 12 settled shares purchased for USD 100 each from a deposit of 1,200. The contract pledges ten shares and borrows 1,000 from January 1 through May 27, 2025, at 0.05. Opening cash is 1,000, security value is 1,200 at an unchanged price and the financing liability is 1,000. NAV remains 1,200. On March 15 accrued interest expense is 10 and NAV is 1,190. The borrower may sell two unencumbered shares. Selling three, pledging another three or splitting the pledged security rejects. In the unchanged-holdings example, an additional deposit of 20 funds the maturity payment of 1,020. Cash then equals zero, recognized interest expense is 20, all 12 shares are free, and final NAV is 1,200 on contributed capital of 1,220.

The lender starts with USD 1,200. The same contract leaves cash of 200 and a financing asset of 1,000. Received collateral appears as ten units of security pledged by the borrower and contributes zero additional NAV. On March 15 interest accrual is 10 and NAV is 1,210. On May 27 the lender receives 1,020 and releases collateral. Final cash and NAV are 1,220 and interest income is 20. Both directions reject early close, partial repayment and duplicate close. An unfunded borrower maturity payment leaves the liability, collateral and cash unchanged.

## Vanilla fixed-floating swap

Deposit USD 1,000. Pay fixed 0.05 and receive the single floating benchmark on USD 1,000,000. The two periods run from January 1 through May 27 and from May 27 through October 20, 2025. Fix the benchmark at 0.06 for the first period and 0.03 for the second, each on the respective start date. There is no principal exchange. On March 15 a signed clean mark of −500 plus net accrued interest of 2,000 gives NAV 2,500. On May 27 the fixed leg owes 20,000 and the floating leg earns 24,000. Net cash received is 4,000, producing a cash balance of 5,000. A payment confirmation of 24,000 rejects.

The second fixed leg owes 20,000 and the floating leg earns 12,000. A deposit of 3,000 funds the net payment of 8,000. Following payment and October 20 settlement, cash and NAV are zero, contributed capital is 4,000 and cumulative recognized net interest is −4,000. The receive-fixed direction reverses both net coupons. Neither payment exchanges the notional. Missing or duplicated fixings, missed coupons, a missing signed clean cutoff mark, early termination and a second settlement reject.
