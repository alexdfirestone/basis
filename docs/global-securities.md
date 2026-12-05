# Foreign cash securities in a USD book

An equity, fund, fixed-rate bond or discount-debt instrument can use EUR, GBP, CHF, CAD, AUD or JPY. The reporting and journal currency is USD. The instrument designates the currency for its price, fees, dividends, coupons, redemption amounts and fund distribution inputs. A foreign security trade settles in the instrument currency. Depositing that currency or exchanging cash through FX_SPOT funds the payable.

## Event and mark inputs

Supply a positive decimal-string `fxRate`, expressed as USD per unit of the instrument currency, on each foreign BUY, SELL, DIVIDEND, COUPON, BOND_REDEEM, EQUITY_CASH_TENDER, FUND_DISTRIBUTION, FUND_DISTRIBUTION_PAYMENT, DISCOUNT_ACCRETION and DISCOUNT_MATURITY. SETTLE requires its own rate for a foreign pending trade. This includes same-day trade and settlement events. All other product-specific requirements still apply. A coupon uses the dated contractual calendar and prior-close entitlement. A corrected declaration or coupon may require a corrected payment.

Supply a local clean mark under the instrument ID and a closing translation rate under `FX:<currency>`. A closing FX rate is also required for an outstanding foreign obligation after the corresponding security position closes. Settlement, maturity and payment do not erase unrelated pending trades. USD instruments retain their existing inputs.

| Quantity | Precision policy |
|---|---|
| Equity/fund clean principal, bond clean principal and purchased/sold accrued | Calculate each invoice component in local currency and round half-even to local minor units |
| Fees, confirmed foreign dividends, coupons and fund payments | Supplied amounts must already be in local minor units |
| Fund ex-date distribution | Multiply each component rate by eligible shares and round the component gross in local minor units |
| Reinvestment, cash tender and redemption | Round the entire position's local cash amount to minor units |
| Local cost allocation, accrual and book income | Up to 18 fractional places, including fractional allocation of local minor units across lots |
| USD booked components and settlement cash translation | Round each component half-even to 18 places |
| Dated clean and accrued security marks | Translate the local valuation before report presentation, preserving the existing valuation precision |

The minor-unit scales are zero for JPY and two for EUR, GBP, CHF, CAD and AUD. CHF electronic security invoices use cents. Existing FX spot and currency cash events preserve their 18-place unit precision. An issued price can have more digits than the currency cash scale. A JPY price of 10.5 on a single share creates a JPY 10 principal invoice under half-even rounding.

## Accounting

At trade date, record clean basis/proceeds, accrued interest and expensed fees in USD using trade-date FX. A buy creates a payable for the local principal plus accrued interest and fees. A sale creates a receivable for local principal plus accrued interest less fees. Preserve both local invoice and USD book value. At a report date, mark pending cash amounts at the closing FX rate. The receivable increase or payable decrease contributes to unrealized P&L.

Settlement clears the historic USD receivable/payable and moves the contractual local cash units. A sale realizes marked receivable value less its book amount. A purchase realizes payable book amount less the translated cash paid. Spending foreign cash also realizes the difference between its dated value and its weighted-average historic USD cost. The two amounts have independent signs. For example, a EUR 100 purchase at 1.20 funded from euros carried at 1.10 and settled at 1.30 realizes a USD 10 payable loss and a USD 20 cash gain.

Each acquisition lot retains quantity, original and remaining clean basis, purchased accrual, acquisition fees and income in both currencies and its acquisition FX rate. FIFO, LIFO, specific ID, HIFO and LOFO support foreign lots. HIFO/LOFO rank USD unit cost. A pooled book allocates its local and USD clean cost independently and retains acquisition identities. For each pooled sale, round total pool cost times the disposed quantity fraction once in each currency, then allocate the sale and residual pools using cumulative rounded boundaries. For pooled return of capital, first reduce the aggregate local cost by the returned amount, capped at zero, and round the remaining aggregate USD cost in proportion to the remaining aggregate local cost. Allocate these new pool totals across lots. Individual lots retain their original acquisition FX even after a pooled adjustment. Sale clean gain equals proceeds less lot cost in each currency. The USD security FX component equals clean USD gain less translated local clean gain. The latest sale closes the exact residual for a fully disposed lot.

At a coupon or sale, earned local interest equals gross accrued proceeds less recovered local purchased accrual. Recognize earned interest using the event FX rate and realize the change in the USD value of the recovered purchased accrual. Allocation differences at the final 18-place boundary remain within dated lot records. Dividend and coupon receipts enter the instrument's currency cash account.

A fund declaration recognizes ordinary and capital-gain income at ex-date FX. Return of capital removes the local cost returned and the corresponding share of historical USD cost. The returned cash above historical USD basis includes FX and any economic gain above local basis. The declared gross receivable translates until payment. A reinvestment acquires shares at payment-date FX and credits residual local cash. Discount debt accretes its local carrying basis through the recognition date and books each increment using that date's FX. Redemption completes local accretion, pays the face invoice and realizes the difference from historical USD clean carrying basis.

## Reports and limitations

The existing monetary columns in accounting, holding, lot, disposal, income and basis reports remain USD. A foreign holding carries its instrument `currency`, `baseCurrency`, local monetary columns prefixed with `local`, and dated `fxRate`. Open and disposed lots include `acquisitionFxRate`. Dated holding P&L includes `securityFxUnrealized` and `securityFxRealized`. A disposal shows `accruedFxRealized` separately from its clean `realizedPnl`. Cash currency rows expose historic USD basis and current USD market value. The accounting row includes `pendingCurrencyBalances` with trade/declaration ID, currency, side, local amount, book amount, market amount and unrealized FX. The aggregate `unsettledFxUnrealized` is included in unrealized P&L. Ledger-history portfolio returns use the translated NAV and external flows.

Foreign repo collateral, cross-currency consideration, foreign splits/mergers/spin-offs and foreign derivative definitions are outside this cash-security profile. Fees are in the security currency. Short cash-security positions, cash overdrafts on settlement, and automatic settlement by conversion from another currency are unsupported. Corporate withholding and jurisdiction-specific tax treatment require separate accounting rules.
