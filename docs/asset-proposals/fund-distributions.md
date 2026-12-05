# USD fund distribution accounting specification

Implemented in the expansion research revision. See [current scope and validation](../asset-expansion.md); the scenarios below remain the independent economic specification.

**Book policy.** The implemented release uses issuer classifications on a single economic book. It records issuer-classified ordinary and capital-gain distributions as two income categories, reduces carrying basis for return of capital (ROC), and recognizes amounts above available basis as realized gains. A jurisdiction-specific tax book requires a named jurisdiction, account regime and effective rules. These examples specify economic reporting and make no determination of taxable income, holding-period character or filing treatment.

## Instrument and events

Admit long-only USD fund shares with observable share prices, equity-style purchases, sales and explicit settlement. The proposed `fundModule: InstrumentModule` validates fund definitions, values shares as quantity times price, and has zero accrued interest. Entitlement receivables belong to the portfolio ledger. Extend the accounting event union with two typed payloads, retaining the existing event envelope, portfolio and instrument IDs, economic date, recorded timestamp and correction link.

```ts
type DistributionDeclaration = {
  type: 'FUND_DISTRIBUTION';
  ordinaryPerShare: string;
  capitalGainPerShare: string;
  returnOfCapitalPerShare: string;
  payDate: string;
};

type DistributionPayment = {
  type: 'FUND_DISTRIBUTION_PAYMENT';
  declarationId: string;
  confirmedGrossAmount: string; // Broker-confirmed USD payment, before reinvestment.
  election: { kind: 'CASH' } | {
    kind: 'REINVEST';
    price: string;
    sharesIssued: string;
  };
};
```

The declaration's effective date is the ex-date. Pay date must be on or after it. Require nonnegative decimal rates with at least one positive component. Use existing bounded decimal inputs, 160-digit arithmetic and an 18-place ledger. For each component, round its total once using half-even, allocate by entitled lot quantity, and assign residual units by largest fractional remainder with acquisition sequence and lot ID as tie-breakers. Retained lot records identify the declaration, issuer category, entitled quantity and amount even after disposal.

- **Entitlement.** Use prior-close trade-date ownership. A purchase before the ex-date qualifies even if unsettled. Ex-date buys are excluded and ex-date sellers retain entitlement. Process declarations before same-day trades and reinvestments. Preserve existing ordering among ordinary events. A newly appended declaration after same-day activity requires canonical replay. Multiple declarations on the same date follow durable source order. Accept one explicitly identified payment per declaration per portfolio, on its stated pay date. A correction to a paid declaration must remain consistent with the independently confirmed payment date and amount.
- **Recognition.** On the ex-date debit distribution receivable for all three components. Credit ordinary and capital-gain distribution income separately. Credit investment basis for the smaller of each lot's ROC and its carrying basis and credit excess to realized gain. Preserve original acquisition provenance and attach the basis reduction and any excess gain to the entitled lot. Reject a reduction that would drive basis below zero. For pooled-average books, allocate from the pre-declaration pool at its common unit basis, reduce up to the pool balance and redistribute remaining basis under the existing pooled rounding rule.
- **Payment.** Record the broker-confirmed gross amount for either election and require it to match the receivable. A cash election debits cash and credits the receivable for that confirmed amount. For reinvestment, debit investment basis for issued shares times execution price, rounded to ledger precision. Debit cash for the difference between confirmed gross and lot cost and credit the receivable for confirmed gross. Require positive shares and price and cost no greater than the receivable. Create one deterministic purchase lot keyed by the payment event, acquired on payment date. A reinvestment on the ex-date earns no part of that declaration. Neither election is an external contribution or withdrawal.
- **Boundaries.** Require explicit issuer rates and broker-confirmed reinvestment fills. Withholding, foreign currencies, short positions, due bills, record-date exceptions, noncash distributions, tax elections and automatic classification from descriptions are outside this first admission.

## Independently calculated acceptance scenario

Deposit $100. Buy and settle lot A of 2 shares at $1 and lot B of 3 shares at $8 before the ex-date. Cash is $74 and total basis is $26. On the ex-date the fund quotes at $5. Declare $1 ordinary income, $0.50 capital-gain income and $2 ROC per share. Use distinct acquisition lots for this table.

| Entitled lot | Ordinary | Capital-gain income | ROC | Basis reduction | Excess gain | Ending basis |
|---|---:|---:|---:|---:|---:|---:|
| A | 2 | 1 | 4 | 2 | 2 | 0 |
| B | 3 | 1.50 | 6 | 6 | 0 | 18 |
| Total | 5 | 2.50 | 10 | 8 | 2 | 18 |

1. **Ex-date close.** Receivable $17.50, cash $74, market value $25 and NAV $116.50. Unrealized gain is $7, realized gain $2 and income $7.50. Journal debits and credits both total $17.50 for the declaration. Under pooled average, the same initial cost gives A/B basis $10.40/$15.60 before ROC and $6.40/$9.60 after ROC. Realized gain is zero and unrealized gain $9. NAV and income are identical.
2. **Cash election.** With the price unchanged, payment leaves cash $91.50, zero receivable, 5 shares, basis $18 and NAV $116.50. In an independent branch, sell and settle both A shares for $10 after the ex-date but before payment. A still receives its entire $7 entitlement. After payment cash is $101.50, B's market value is $15, and cumulative realized gain is $12.
3. **Reinvestment election.** Without the intervening sale, issue 3.5 shares at $5. Cash stays $74, receivable falls to zero, and the new lot costs $17.50. Total quantity is 8.5, basis $35.50 and market value $42.50. NAV remains $116.50. A separate 3.49-share fill at $5 leaves $0.05 cash residual and $17.45 new basis.
4. **Late reclassification.** After payment, replace the declaration at its original ex-date with $2 ordinary income, $0.50 capital-gain income and $1 ROC per share. The issuer has reclassified $5 of ROC as ordinary income. At a knowledge cutoff before this correction, income is $7.50, realized gain $2 and unrealized gain $7. At a later knowledge cutoff, A's and B's ending bases are $0 and $21. Ordinary income is $10, capital-gain income $2.50, realized gain zero and unrealized gain $4. The ex-date receivable is $17.50 under both classifications. In the cash branch, confirmed gross stays $17.50, settled cash $91.50 and NAV $116.50. In the reinvestment branch, the confirmed fill remains 3.5 shares at $5, cash $74 and NAV $116.50. Total reinvested-portfolio basis rises from $35.50 to $38.50.

   **Changed gross amount.** In a separate branch, lower ROC to $1 while leaving ordinary income at $1. The resulting $12.50 entitlement conflicts with the recorded $17.50 payment. Reject the declaration correction alone for either election. Accept an atomic correction of both records only if independent evidence confirms a revised payment of $12.50. For cash, the corrected journal then leaves $86.50 cash. For reinvestment, a confirmed 2.5-share fill at $5 leaves $74 cash and creates $12.50 of new basis. Both corrected branches have NAV $111.50 at the $5 quote. An unchanged 3.5-share fill still fails because its $17.50 cost exceeds the revised gross. Resolve declaration, payment and lot references through their correction chains. A refund occurring on a later date is a separate cash movement outside this first admission.
5. **Mixed portfolio.** Add a separate $50 deposit and buy and settle one equity share for $50. Mark it at $55. At the original fund cash-payment close, combined cash is $91.50, market value $80, basis $68, income $7.50, realized gain $2, unrealized gain $12 and NAV $171.50 on $150 contributed. Verify each holding and consolidated totals. For a performance witness, value the fund at $8.50 immediately before the $3.50 ex-date distribution and at $5 afterward. The $17.50 receivable offsets the price drop, giving zero holding-period return. Both payment elections preserve wealth and generate zero external flow.

## Implementation gates

1. Add the asset discriminator, strict HTTP schema, durable wire format, declaration/payment IDs, pending entitlement state and correction-aware reference resolution. Stage pending state and touched lot records atomically with balances and journals. Retry original and superseded events, fail the second event in a batch, and force a SQL insert failure. Assert unchanged cash, NAV, receivable, audit head and state after restart.
2. Implement the independent oracle from the economic rules and literal witnesses before enabling the new module. Verify all six disposal policies, including HIFO/LOFO rankings after ROC, specific-lot references after correction and pooled rounding. Include sales on the ex-date, same-day buys, unsettled ownership, zero basis, fractional residuals, late declarations, repeated corrections, missing and duplicate payments, classification-only corrections with confirmed gross preserved, mismatched gross corrections for both payment elections, invalid reinvestment and per-portfolio elections. Assert exact journal postings, open/closed lot records, income categories, basis adjustments and excess gains without fabricated sales.
3. Extend accounting, holdings, tax-lot and bundle reports plus performance flow classification. Check the existing equity and fixed-rate bond corpus unchanged. Add mixed fund/equity/bond books with portfolio selection, six lot policies, changing prices and both historical cutoffs. Preserve exact response and error parity across cold replay, restart, external writers, disabled caches, both journal policies and ineligible projections.
4. Register the fund module with projection reuse disabled until its callbacks and custom registry dispatch pass independent checks. Add immutable original method identities and extend the native registry guard only after update-specific tests prove that committed rows, same-day declaration ordering, corrected references and pending entitlements reproduce full replay. Exercise callback, iterator and Decimal-config mutations, including custom getter call counts.
5. Require full instrument-module coverage, targeted semantic mutants and frozen independent scenario expectations. Mutate ex-date ownership, ROC caps, income category, reinvested basis and external-flow handling. Measure first reads, changed quotes, write/read cycles, late classifications and many-lot memory under the existing paired HTTP/SQLite protocol before admission.

The fund class now has independent literal/generated outcomes and lifecycle regressions. Each source revision must pass admission; the retained-state fast path remains separately gated. [Asset admission process](../api-research-and-asset-expansion.md) · [Accounting report state reuse](../api-projections.md)
