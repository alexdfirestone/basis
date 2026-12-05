# Accounting audit of the first research slice

Independent checks found and corrected four financial failure modes:

- A second coupon event with a different event ID could credit the same payment twice. The engine now tracks paid coupon dates by portfolio position and rejects duplicates.
- Accrued interest reset on a coupon date even if no payment was recorded. Reports now require the missing coupon event; subsequent bond trading cannot erase the missing entitlement by disposing of the position.
- An unredeemed matured bond remained valued as a live security. Reporting now refuses an open matured bond until redemption accounting is implemented.
- A late correction to an earlier same-day buy could replay after a later sell. Corrections now retain the original event's intra-date position.

The initial implementation also rejects trades on coupon payment dates or whose settlement crosses a coupon date, because entitlement/ex-coupon treatment is not implemented. This is an explicit scope boundary, not an approximation.

`test/audit.test.ts` contains six regression tests covering these cases and checks that a valid recorded coupon restores reporting.

## Remaining limits

- Quotes, coupon events, and dividends are supplied inputs; the system is not a market-data or custodian reconciliation feed.
- No redemption, corporate actions, amortized-cost/effective-interest bond accounting, tax accounting, FX, shorts, or derivatives are supported in this slice.
- Coupon entitlement is deliberately limited to holdings that do not cross unsupported payment-date trading boundaries. Reporting a missing coupon fails rather than inventing an overdue receivable.
- API writes and historical reports replay complete stored history. Streaming engine benchmarks do not imply equivalent API/SQLite throughput.
- Event fingerprints grow with event count; open lots and touched positions grow with activity. FIFO lot deletion currently uses array splicing and is a candidate for future profiling.
- Performance and analytics helper inputs are explicit; the platform does not yet construct all valuation periods, benchmarks, and cash-flow series automatically.

Passing these checks establishes reproducible prototype behavior within the declared scope; it is not certification against an independent custodian ledger or a production accounting standard.
