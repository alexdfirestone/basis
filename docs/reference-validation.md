# Reference books and adversarial reconciliation

The reference layer checks cash, positions, open lots, disposed lots, income, NAV and historical returns against expectations created independently of the production accounting code. Its portable JSON contract is in `src/validation/reference-contract.ts`; a replacement implementation needs only an adapter that accepts the input side and returns the specified outcomes. Expectations never enter the implementation adapter.

## Evidence classes

The source archive is `data/reference-books/external-expectations.json`. Raw documents, retrieval URLs, hashes, normalization and unresolved source issues are retained beside it. The following cases are eligible for engine replay:

| Case | What the external source supports | What is reconstructed or unverified |
|---|---|---|
| Fidelity April 2011 sample IRA | Printed opening/closing cash and NAV, closing quantities and basis, endpoint security values, quoted closing prices, dated distributions and four cash checkpoints | Opening lots/funding are synthetic reconstructions. Opening quantities are assumed unchanged from closing positions given listed activity; opening marks are inferred from market value divided by quantity. No actual acquisition lot identities or daily price history. |
| IBKR October 2010 long-stock sleeve | Seven printed acquisition rows with dates/timestamps, quantities, unit costs, rounded lot basis/value/P&L and two aggregate positions | Row identifiers are local document locators. Funding and settlement reconstruction are synthetic. Shorts, borrowing, foreign balances and whole-account cash/NAV/returns are excluded. |
| IBM/Kyndryl Form 8937 example | Issuer-published hypothetical acquisition, 50 parent shares, 10 distributed shares, explicitly rounded 4.2% child allocation and resulting 5,269/231 USD basis | This is an issuer example, not a real investor account. Funding/settlement identifiers are synthetic; no full-account return or tax certification is claimed. |
| Apple 3.35% 2027 note | Published issuer contract terms | The 36-unit par purchase, funding, marks, coupons and redemption outcomes are an independent synthetic witness derived from those terms. They are not externally observed transactions or receipts. |

Fidelity cash-sweep holdings are mapped to cash. Its supported ETF share sleeve uses equity trade/dividend mechanics; this does not establish independently observed fund ex-date entitlements. Closing mark calculations are checked using independently printed prices, while opening valuation reconstruction checks consistency with supplied component values rather than independent price discovery. Intermediate Fidelity checkpoints assert only the printed cash balance; carried security marks are not treated as external daily observations.

Fidelity's interval return is derived from its printed NAV endpoints, with the reconstructed book containing no external flow during the interval. It is not a printed external TWR. Separately, the return kernel is checked against the IBKR sample's rounded 1.64% daily return using its supplied NAV endpoints and an explicitly disclosed zero-external-flow assumption. The full IBKR account is not replayed by that kernel check.

The Fidelity taxable sample contains an unpriced municipal bond, unavailable historical cost fields, and an April 22 versus April 25 income-date discrepancy. Its full daily book remains ineligible. Treasury examples require actual/actual and stub conventions that remain unsupported; the harness records the gap and does not replace those conventions with ACT/365 or 30/360. Every unexecuted source group remains listed in `skippedSourceBooks` with source issues and missing fields.

## Independent daily families

The generator imports no production engine, money library, valuation, lot selection or report code. Integer/rational equations specify:

- Two equity acquisitions, fees, T+1 settlement, dividends, partial sales under all six policies, a split, an end-of-day capital flow and optional whole-position cash tender. Late acquisition corrections are also checked before and after their knowledge cutoff.
- Monthly coupon bonds with two acquisitions and purchased accrued interest, daily accrual, final coupon and full maturity redemption. The deliberately chosen 365 USD face and 12% rate produce 0.12 USD daily accrual and a 3.65 USD nominal monthly coupon per unit, without recurring ledger fractions.
- Fund ordinary/capital-gain distributions and return of capital, including basis exhaustion, excess realized gain and later cash payment.
- A combined daily query over three distinct portfolios, including independent per-portfolio capital, all active lots, complete income/disposal histories and consolidated linked returns.

Bond purchased accrued interest is invoiced through settlement date; current report accrual is measured through the valuation date. For the Apple witness, annual coupon is 1,206 USD, the semiannual payment is 603 USD, purchased accrual is 6.70 USD and November current accrual is 301.50 USD. The 294.80 USD earned since purchase is a different quantity. This distinction was checked during expectation design before the final corpus freeze; it is not classified as a production defect.

Disposal assertions include selected quantity, principal basis/proceeds, realized P&L, sale and acquisition fees, original principal/accrual provenance, acquired/disposed dates and disposal policy. Income assertions include type, lot/event identity, entitled quantity, gross amount, purchased-accrual recovery, earned income and fund return-of-capital excess gain. Empty terminal holdings do not excuse missing disposal or income history.

## Comparison contract

Synthetic monetary expectations are exact. Source statements print monetary values to cents, so only named monetary fields in those external cases use a 0.005 USD display tolerance. Quantity, identity, date and policy fields never inherit that tolerance. IBKR's displayed lot-basis sum can differ from its displayed position basis by a cent; each printed row and aggregate is checked against its own print interval without forcing the rounded displays to sum exactly.

The comparator rejects missing, extra and duplicate rows. Within each declared row it checks the specified financial fields; unspecified metadata/fields are not certified. Source-derived and structural assertions must not be counted as independently published financial observations merely because they belong to an external reconstruction case. Exact field coverage and missingness are exported in the report.

The core adapter replays each historical query. Service modes append one event per durable transaction, query actual reports, test rejected-write atomicity, and reopen SQLite before re-querying. Mixed-book capital comes from actual selected-portfolio history queries, not from expected values or a second calculation over input events. Reopened queries preserve the normal accounting and integrity checks.

## Saved loop and admission

```sh
npm run build
node dist/src/validation/reference-loop.js \
  --seed 739391 --cases 30 --service-every 6 \
  --output artifacts/reference-round-01

# Replay precisely the previously frozen cases in a fresh process.
node dist/src/validation/reference-loop.js \
  --replay-corpus artifacts/reference-round-01/corpus.json \
  --output artifacts/reference-round-01-repeat

# New generated cases with the same externally published anchors.
node dist/src/validation/reference-loop.js \
  --seed 1979183 --cases 30 --service-every 6 \
  --output artifacts/reference-round-02
```

The requested `cases` count controls generated parameter seeds; some seeds emit both current and historical-knowledge views, and a mixed book is added. External anchors and the issuer-terms-derived bond witness are additional cases. The report records actual counts. Every eligible external case and every mixed case receives core, service and reopened evaluation. Other generated cases receive core evaluation and a deterministic service/reopen subsample; `--service-every 1` runs all modes for every case.

Before evaluation, the CLI writes the complete expected corpus. It binds the implementation, actually executing driver, optional baseline, runtime dependencies, package files and all external evidence bytes before and after execution. It saves raw outcomes, per-case hashes, semantic input/expected/output hashes, explicit coverage, failures and partial progress. Unknown or malformed options reject, outputs are not overwritten, and fatal errors after creation leave a failed status artifact.

Failures retain their original input and expected values. A bounded minimizer removes only unnecessary intermediate checkpoints while preserving the same failure, the endpoints, external-flow checkpoints, and the entire transaction history. This is checkpoint minimization, not a claim of a minimal transaction-level counterexample. The separate foundation adversarial loop provides more focused defect reproducers.

`--baseline-root` optionally evaluates compatible cases against an archived implementation. Both versions are judged against the independent expectations. A baseline failure cannot make an incorrect current implementation eligible. New tender/redemption cases are explicitly incompatible with pre-feature baselines.

Unit sensitivity tests deliberately corrupt cash, quantities, basis, income, fees, closed-lot realization, identifiers and returns. Other tests check duplicate/missing rows, print-tolerance boundaries, malformed numeric output, seed reproducibility and counterexample preservation. The root asset-admission command invokes the bounded reference CLI and repeats the saved corpus in a fresh process. Two clean terminal rounds remain bounded evidence, not proof that no further defect exists.
