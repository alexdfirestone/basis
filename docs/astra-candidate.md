Final six-method integration results and the selected-parent continuation are recorded in [artifacts/RESULTS.md](../artifacts/RESULTS.md). Earlier trial tables below describe their recorded development snapshots.

# Astra bond accrual experiments

The first reviewed candidate reduced median replay and reporting time from 725.6 ms to 196.9 ms (3.68×). The reporting portion fell from 606.4 ms to 120.3 ms (5.04×). 5 paired, fresh-process trials checked the same report digest and all five disposal methods before admission to the archive. [First experiment manifest](../artifacts/research/ad4d8a52-1e03-4145-809d-27bfe0cb3934.json)

## Change

The reference generates the complete coupon calendar for each accrued-interest call, filters it to dates at or before valuation, then computes a year fraction. Many portfolios hold bonds with the same contractual terms and receive valuations on the same date.

The candidate shares up to 256 calendars within one module instance. Each calendar is keyed by issue date, maturity date and coupon frequency. On a new valuation date, a binary search locates the preceding coupon. The calendar remembers its last year fraction together with its valuation date and day-count convention. Each position still uses its own quantity, face and coupon rate, with the original decimal multiplication order and rounding. Inserting the 257th distinct calendar evicts the oldest. The module delegates principal, clean market value and instrument validation to the reference.

The module exports `createCandidate()` for a fresh cache and `bondCandidate` for ordinary module injection. Its TypeScript source depends on the project's core money helpers, instrument types and bond calendar functions. [Candidate source](../src/research/candidates/bond.ts)

## Grading

The integrated fixture replays 912 events across 48 mixed portfolios. Each portfolio has several differently priced bond lots, two scheduled quarterly payments and one semiannual payment. For 32 dates, the grader hashes all accounting reports. The final digest also includes 288 open lots, 48 disposal records, 336 income records and 48 portfolio reconciliations. The grader compares the digest with a fresh reference run after recording timing and memory.

The 1,095 contract checks cover ACT/365 and US 30/360, annual through monthly schedules, leap dates, issue and maturity boundaries, fractional inputs and invalid inputs. Four portfolios are also replayed at six historical cutoffs under each of FIFO, LIFO, HIFO, LOFO and specific identification. The grader compares the full ledger, journals, open lots, realized disposals, attributed income and reports. Independently calculated gains distinguish all five elections on the same sale. The first integrated archive records the digest `2e6d9a85a366682a59921787780288680ac85a461f0623954e5388250808e690`. [Grader](../src/research/grade.ts) · [First candidate tests](../test/candidate.test.ts)

## Second proposal

The controller selected `astra-bond-v1` at temperature 0.5 with seed 42. Its archive contained one eligible parent. The next candidate retains up to eight valuation dates per calendar, with a separate year fraction per day-count convention. This addresses portfolios holding both ACT/365 and US 30/360 bonds with otherwise identical coupon schedules. It also remembers the last successfully validated valuation date to avoid repeating date parsing across positions in one report.

Calendar construction takes O(n) for n coupon dates. A new valuation date on a cached calendar takes O(log n) for the preceding-coupon search. A repeated date and convention requires an expected O(1) map lookup. The upper bounds are 256 calendars, 2,048 date entries and 4,096 fraction strings. Sequential single-convention valuations can pay for an extra map lookup without reusing an entry. Performance and admission are determined by the controller's next independent trial. [Selected parent](../artifacts/research/loop/request-0.json) · [Second candidate](../src/research/candidates/bond-v2.ts)
