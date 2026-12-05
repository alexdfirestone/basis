# Accounting foundations and current scope

The current release is a local portfolio-accounting research platform. Its focus is reproducible accounting, tax-lot tracking, and implementation experiments. This document records supported behavior and explicit accounting limits.

## Numerical accounting domain

Scalar inputs have at most 18 fractional places and absolute value below `1e30`. Derived ledger postings and accumulated account balances must remain inside that same monetary domain. Held quantities are nonnegative and below `1e30`. Out-of-domain products or aggregate changes reject atomically; individually valid trade inputs do not guarantee that their resulting invoice or position fits the supported domain.

Internal arithmetic uses 160 significant digits and half-even rounding. Each accepted scalar has at most 48 coefficient digits, so a three-input invoice product needs at most 144; the supported bond accrual calculation multiplies by an integer day count before dividing by the convention denominator. This avoids multiplying an annual amount by an already rounded year fraction. Ledger values round to 18 places, while report valuations may retain wider fractional results. Exact fixed-point/rational test oracles separately check invoices, quantities, journal balance, disposal allocation, and boundary rounding. A bounded, higher-precision report identity check is distinct from those exact ledger assertions.

The widened precision and derived-value guards address accepted transactions that previously lost a small fee or quantity increment, and minimum-unit double rounding. Historical benchmark artifacts retain the precision and source revision that produced them; they must not be relabeled as measurements of this revision.

## Tax-lot accounting scope

Acquisitions create individually identified lots with original quantity, clean principal cost, purchased accrued interest, acquisition fees, and acquisition date. Remaining quantity, cost, purchased accrued interest, remaining acquisition fees, and recognized income follow partial disposals and income allocations.

Disposal selection supports FIFO, LIFO, HIFO, LOFO, and explicit specific-lot quantities. HIFO/LOFO compare clean book cost per unit. Disposal records identify the sale event, acquisition event, method, selected quantity, allocated clean cost and proceeds, selling fees, purchased and sale accrued interest, and realized clean P&L. Dividend/coupon records preserve per-lot payment allocation even after the lot closes.

Open-lot reports allocate position clean market value and accrued interest to remaining lots with a final-lot residual. The allocation retains the complete position value and avoids a negative final allocation for very small values. Reports reconcile lot clean cost, market value, accrued interest, unrealized P&L, and the cash/receivable/payable bridge to portfolio NAV. Missing coupons and unredeemed maturities retain the accounting report's fail-closed behavior.

Costs in these reports are **book costs**. Acquisition fees are tracked separately and expensed under the configured accounting convention; they are not silently capitalized into a tax basis. No jurisdiction-specific treatment is inferred. Pooled average is implemented as the explicit book policy described below, not as a sale-level disposal override. Fund return of capital, supported stock corporate actions, discount accretion and cash-only tenders have explicit economic basis rules described in [asset expansion](asset-expansion.md) and [foundation accounting](foundation-accounting.md). Wash sales, jurisdiction-specific tax elections/adjustments, holding-period tax classifications, withholding and tax forms remain outside the supported scope. A supported disposal method is not a claim that it is permitted for every account or tax jurisdiction.

Historical corrections append events and rebuild lot/disposal history under the selected economic and knowledge dates. Derived report snapshots are detached and frozen in memory; they are not a separately retained, tamper-evident regulatory archive.

## Explicit pooled-average book policy

`pooledAverageCostBooks` selects portfolio/instrument pairs, for example `{ P: ['B'] }`. Configuration is copied and frozen for the engine lifetime; replay uses the same policy. The five disposal-selection methods remain distinct from this sixth accounting policy. A pooled book rejects per-sale disposal methods and specific-lot instructions.

The pool contains clean principal cost only. A purchase redistributes total clean book cost proportionally across the remaining acquisition quantities. A sale removes the pool average cost times quantity sold, rounded half-even to 18 decimal places; full liquidation removes the exact remaining cost. Reallocation uses integer rational arithmetic and cumulative rounded boundaries, so residuals cannot remain stranded in closed lots. FIFO determines which acquisition identities supply sold units and their associated purchased accrued interest and fees; it does not determine clean disposal cost in a pooled book.

Original acquisition quantity and cost remain available. Purchased bond interest, acquisition fees, and income lineage remain attached to their acquisition records rather than being silently averaged into clean cost. Frozen basis-adjustment records and lot-tagged investment journal transfers explain each reallocation; transfers net to zero across the pool. Per-lot investment journal balances reconstruct current allocated clean costs, including after partial sales and residual transfers.

The policy is explicit accounting behavior. It does not establish eligibility for average-cost taxation in any jurisdiction or account. Changing an existing book's policy is not a sale-level switch; the current implementation requires constructing/replaying a separately configured book and comparing its results.

The trusted research grader checks pooled books alongside FIFO, LIFO, HIFO, LOFO, and specific identification. Its four pooled realized-P&L constants were independently computed using Python Decimal with 80-digit precision and half-even rounding to 18 places, rather than derived from the implementation under test. `test/audit-pooled.test.ts` independently checks pooled bond principal versus purchased-interest lineage, full liquidation, and journal reconstruction under minimum-unit rounding.

## Measurement boundaries

Engine-only benchmarks exclude API/SQLite persistence unless explicitly stated. Runs disabling disposal or journal retention must be labeled accordingly and cannot substantiate full audit-history throughput. Historical API requests currently replay stored history, which is a separate scaling problem from repeated reports over materialized positions.

Profile names such as “smaller” or “large” describe hypothetical workloads, not measured transaction volumes for named firms. Public 13F and fund holdings calibrate concentration and security mix; generated transactions and prices are synthetic.

`test/tax-lots.test.ts` verifies report reconciliation, method provenance, detached snapshots, tiny-value allocation, and lifecycle rejection. `test/lot-methods.test.ts` verifies selection and allocation behavior in the core. These checks verify the supported accounting slice; they do not validate jurisdiction-specific tax treatment.
