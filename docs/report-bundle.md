# Report bundle for USD equities and fixed-rate bonds

The API produces eight reports for one valuation date across selected long-only portfolios. The TypeScript function accepts replayed portfolio states. The HTTP endpoint reads events from the store and applies the requested cutoffs before valuation.

## TypeScript

From a TypeScript entry point at the project root, use the engine's instrument and module registries. Supply a price as a decimal string for every open instrument. Replay with disposal history enabled when the three historical reports are required.

```ts
import { reportBundle } from './src/reports/bundle.js';

const asOf = '2025-03-05';
engine.replay(events, { asOf });
const rows = reportBundle(
  engine.states.values(), engine.instruments, engine.modules, { E: '24.50' }, asOf,
);
const totalNav = rows.consolidation[0].nav;
const differences = rows.lotReconciliation.filter(row => !row.reconciled);
```

| Result array | Contents |
|---|---|
| `accounting` | One row per selected portfolio with cash, clean market value, accrued income, cost basis and NAV |
| `consolidation` | One consolidated accounting row, including a zero total for an empty selection |
| `holdings` | Open positions with quantities, principal, accrued interest and NAV weights |
| `openTaxLots` | Remaining book-cost lots with allocated clean and accrued values |
| `lotReconciliation` | Per-portfolio differences between the open lots and accounting totals |
| `disposalTaxLots` | Realized disposal records by lot |
| `incomeTaxLots` | Per-lot dividend and coupon allocations |
| `basisAdjustments` | Historical basis adjustments for pooled-average books |

The function consumes the input iterable once. Within the synchronous call, accounting values each open position once and shares its clean value and accrual with holdings and open lots. A subsequent call reads the supplied states, terms, quotes and modules again. Custom valuation callbacks should be deterministic and leave those inputs unchanged during the request. A callback that mutates inputs or varies its result by call count can produce different results when the reports are invoked separately.

The open-lot calculation preserves the standalone rounding rules. Each nonfinal lot's clean value and accrued interest are rounded down to 18 decimal places. The final lot receives the residual of each position total. Reconciliation uses the actual output rows and retains decimal precision for differences. Missing prices, unpaid required coupons, matured bonds awaiting redemption and inconsistent lot quantities still raise report errors.

## HTTP

```sh
curl --json '{"asOf":"2025-03-05","prices":{"E":"24.50"},"portfolioIds":["P"]}' \
  http://127.0.0.1:3000/reports/bundle
```

The JSON response includes the eight arrays above, `asOf` and `knownAt`. The effective-date cutoff is `asOf`. Optional `knownAt` restricts replay to events recorded by that timestamp and defaults to `null` in the response. Omit `portfolioIds` to include all portfolios, or pass an empty array for an empty selection. Set `includeJournals` to `true` to include journal entries for the selected portfolios. When bearer access is configured, send a read or write token.

The service uses a single database read snapshot. Its bounded cache can reuse a serialized response for an identical report request at the same store revision. The report kind, cutoffs, prices, portfolio selection and journal flag participate in the cache key. A new revision invalidates cached responses.

The benchmark times generation of the eight arrays from already-replayed states. Event replay, HTTP handling, JSON serialization and the standalone TWR, XIRR and attribution calculations are outside that timing.
