# External accounting reference evidence

The frozen public archive provides **field-level external observations**, not a complete externally reconciled daily institutional book. There are seven downloaded sources and nine normalized reference groups with157 observations and seven long-lot rows. Five source documents supply the normalized records; two additional statement candidates remain archived but are not used as expectations.

The records are in [external-expectations.json](../data/reference-books/external-expectations.json), with raw-file URLs, retrieval times and SHA-256 hashes in [downloads.json](../data/reference-books/downloads.json). [normalize.py](../data/reference-books/normalize.py) verifies every raw-file hash, parses the IBKR long-lot table directly and regenerates the reviewed PDF transcriptions. It does not import engine calculations. Original customer-identifying fields are not copied into normalized records; portfolio IDs are research aliases.

## Evidence classes

| Reference | Externally supplied evidence | Boundaries |
|---|---|---|
| Fidelity sample IRA, April2011 | Four holding quantities, aggregate cost bases, beginning/ending market values, closing quotes, monthly NAV endpoints, two dated distributions, income total and cash-sweep balances | No acquisition-lot identities, daily security marks/NAV, ex-dates or published returns. FDRXX is a cash-sweep fund; modeling it as cash is an adapter abstraction. |
| Fidelity sample taxable account, April2011 | Nine priced holdings, two known cost bases, cash-sweep balances on transaction dates, income and monthly NAV endpoints | Seven equity bases are explicitly unknown. A municipal security is unpriced and excluded from the source NAV. Its rate-reset economics and pre-period lot history are unavailable. |
| IBKR sample long-stock subset, October27,2010 | Seven opening-lot rows for STEM/ZLCS, acquisition timestamps, quantities, printed unit costs/bases, closing market values and unrealized P&L | Whole account includes unsupported shorts and negative foreign cash. Local row IDs are not external broker lot identifiers. The long subset has no separately reported cash, NAV or return. |
| IBKR whole-account envelope | Printed opening/closing NAV, cash, stock value, negative interest accrual and daily1.64%TWR | Whole-account economic replay is unsupported. A standalone return calculation using supplied endpoints is a distinct check; assuming zero external flows must be disclosed. |
| IBM/Kyndryl Form8937 | Issuer's illustrative single-lot acquisition,1-for-5 distribution, prices and allocated parent/child basis | Published hypothetical example, not an investor statement. The issuer's rounded4.2% allocation is an explicit example input. |
| Apple3.350%2027 note | Issuer's contractual issue/maturity dates, rate, payment frequency, day-count basis and principal obligation | Coupon values calculated from these terms are independently derived, not externally printed account receipts. Recorddates, business-day deferrals, calls and denomination requirements must be respected or explicitly excluded by the chosen witness. |
| Treasury coupon examples | Government-published regular, short-first and long-first coupon amounts | Hypothetical calculations using Treasury semiannual actual/actual conventions and published daily-decimal rounding. They cannot be silently mapped to ACT/365 or30/360. Unsupported cases stay coverage gaps. |

The public sources are [Fidelity's sample statement](https://www.fidelity.com/misc/buffers/pdf/sample-statement.pdf), [IBKR's individual activity sample](https://www.interactivebrokers.eu/images/common/Statements/sample_html_individual.htm), [IBM's Form8937](https://www.ibm.com/investor/att/pdf/Form-8937-Report-of-Organizational-Actions-Affecting-Basis-of-Securities.pdf), [Apple's SEC-filed note terms](https://www.sec.gov/Archives/edgar/data/320193/000119312517036283/d340350dex41.htm), and [31CFR356 AppendixB from GovInfo](https://www.govinfo.gov/content/pkg/CFR-2025-title31-vol2/xhtml/CFR-2025-title31-vol2-part356.html). Publisher rights remain with the respective publishers. No open-data redistribution license is asserted for the broker or issuer documents; this archive is local research evidence. The government publication is separately identified.

## Source differences that must remain visible

The IBKR STEM printed lot costs add to 1949.21, while its printed aggregate basis is 1949.20. Multiplying each quantity by its published six-decimal unit cost gives 1949.202300, which rounds to the aggregate 1949.20. Reconciliation must preserve independent line-item rounding; it must not alter a source number to force the displayed cents to sum. The frozen normalizer/archive prose contains a typo (`1949.2036`); its machine arithmetic check already records the correct 0.002300 difference. The [campaign erratum](../artifacts/foundation-reconciliation-20261201/RESULTS.md) preserves the measured archive without changing financial expectations.

The Fidelity taxable sample lists one3.75 municipal-interest transaction under April22 but its cash-sweep addition under April25. Both dates are retained. The adapter must not silently choose one as the universal economic date. This source ambiguity is separate from an engine bug.

IBM's example allocates a5500 basis to5269 for50 IBM shares and231 for10 Kyndryl shares using95.8%/4.2%. The printed prices imply a more precise FMV ratio. Reproducing the stated example uses the published rounded allocation; replacing it with the exact ratio would answer a different question.

## Comparison contract

Each observed value records `classification: externally-reported` and a page or table locator. Decimal amounts remain strings. Source statements typically print dollars to cents, so an adapter may compare each monetary field within its explicit half-cent print precision. A blanket percentage tolerance is inappropriate. Quantities and dates should match their source precision exactly.

Opening events reconstructed from aggregate basis, artificial funding, subsequent synthetic transactions, daily prices between printed dates, derived returns and local lot IDs are **adapter-derived or synthetic**. They must be labeled separately. A NAV return calculated from source endpoints is independently derived, even when its inputs are externally printed. There is no publicly sourced daily price series in this archive that independently establishes every day's NAV or return for either Fidelity book.

The archive is sufficient to test real document formats, externally printed holding/basis values, cash/income bridges, lot rounding and issuer corporate-action outcomes. It does not establish a real firm's complete transaction history, multi-period tax-lot reconciliation, or end-to-end custodial certification.

## Reproduce

```sh
python3 data/reference-books/normalize.py
```

The PDF values were reviewed against rendered pages. The downloaded raw bytes and their hashes are the source of record; extracted text is a convenience artifact, not an alternative reference. `normalization.scriptSha256` binds each generated result to the exact normalizer version.
