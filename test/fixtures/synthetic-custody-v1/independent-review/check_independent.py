"""Independent closed-form checks for the fixed synthetic book, not an engine.

Expected values below come from the published scenario arithmetic. This checker
does not import the generator or production accounting code. It uses exact
Fraction returns and integer cents, and never derives expected values from the
observations it compares.
"""
from pathlib import Path
from datetime import date, timedelta
from fractions import Fraction
from decimal import Decimal, localcontext, ROUND_HALF_UP
import csv
import json
import hashlib

HERE = Path(__file__).resolve().parent
DATA = HERE.parent / "data"
CHECKS = 0

def check(actual, expected, name):
    global CHECKS
    assert actual == expected, (name, actual, expected)
    CHECKS += 1

def load_csv(name):
    with (DATA / name).open(newline="") as f:
        return list(csv.DictReader(f))

def cents_round(numerator, denominator):
    return (2 * numerator + denominator) // (2 * denominator)

def return_string(value):
    with localcontext() as c:
        c.prec = 100
        d = Decimal(value.numerator) / Decimal(value.denominator)
        return str(d.quantize(Decimal("0.000000000001"), rounding=ROUND_HALF_UP))

initial_nav = 2000000 + 120 * 10500 + 100 * 2000 + 1000000 + 15165
check(initial_nav, 4475165, "hand opening NAV")
check((date(2024, 12, 31) - date(2024, 9, 30)).days, 92, "opening accrued days")
check((date(2025, 3, 31) - date(2024, 9, 30)).days, 182, "coupon period days")
check(cents_round(30000 * 92, 182), 15165, "opening accrued coupon")

# Net disposal proceeds and original-basis elections, independently worked out.
methods = {
    "FIFO": {"first_cost": 420000, "second_cost": 150000},
    "LIFO": {"first_cost": 450000, "second_cost": 135200},
    "HIFO": {"first_cost": 530000, "second_cost": 135200},
    "SPECIFIC": {"first_cost": 410000, "second_cost": 132650},
}
first_net, second_net = 45 * 11000 - 450, 25 * 5800 - 250
check(first_net, 494550, "first disposal net proceeds")
check(second_net, 144750, "second disposal net proceeds")
daily = load_csv("daily.csv")
holdings = load_csv("holdings.csv")
lots = load_csv("lots.csv")
check(len(daily), 360, "daily row count")
check(len(holdings), 1080, "holdings row count")
daily_by_key = {(r["method"], r["date"]): r for r in daily}
holdings_by_key = {(r["method"], r["date"], r["asset"]): r for r in holdings}
check(len(daily_by_key), len(daily), "unique daily keys")
check(len(holdings_by_key), len(holdings), "unique holdings keys")

opening = json.loads((DATA / "opening.json").read_text())
check(opening["cash_cents"], 2000000, "raw opening cash")
check(opening["bond_accrued_cents"], 15165, "raw opening accrual")
check([(x["lot"], x["quantity"], x["original_basis_cents"]) for x in opening["lots"]],
      [("A", 30, 240000), ("B", 40, 480000), ("C", 50, 500000),
       ("F", 100, 200000), ("D", 10000, 1000000)], "raw opening lot specification")

anchors = []
economics_by_day = {}
for method, costs in methods.items():
    previous = initial_nav
    previous_income = 0
    linked = Fraction(1)
    for n in range(1, 91):
        day = str(date(2024, 12, 31) + timedelta(days=n))
        r = daily_by_key[method, day]
        # Closed forms derive economic state directly from the scripted dates.
        cash = (2000000 + 494550 * (n >= 14) + 500000 * (n >= 15)
                + 7500 * (n >= 36) - 110200 * (n >= 43)
                - 100000 * (n >= 64) + 144750 * (n >= 71)
                + 30000 * (n >= 90))
        receivable = 494550 * (10 <= n < 14) + 144750 * (69 <= n < 71)
        payable = 110200 * (41 <= n < 43)
        external = 500000 * (n == 15) - 100000 * (n == 64)
        equity_div = 7500 * (22 <= n < 36)
        fund_div = 2000 * (49 <= n < 56)
        accrued = 0 if n == 90 else cents_round(30000 * (92 + n), 182)
        equity_qty = 120 if n < 10 else 75 if n < 34 else 150 if n < 41 else 170 if n < 69 else 145
        fund_qty = 100 + (n >= 56)
        equity_price = 10500 + 8 * n if n < 34 else 5250 + 4 * n
        equity_value = equity_qty * equity_price
        fund_value = fund_qty * 2000
        bond_value = 10000 * (10000 + 2 * n) // 100
        equity_basis = (1220000 - costs["first_cost"] * (n >= 10)
                        + 110200 * (n >= 41) - costs["second_cost"] * (n >= 69))
        fund_basis = 200000 + 2000 * (n >= 56)
        clean_positions = equity_value + fund_value + bond_value
        basis = equity_basis + fund_basis + 1000000
        booked_cash = cash + receivable - payable
        clean_nav = booked_cash + clean_positions
        nav = clean_nav + equity_div + fund_div + accrued
        income = 7500 * (n >= 22) + 2000 * (n >= 49) + 30000 * (n == 90) + accrued - 15165
        realized = ((first_net - costs["first_cost"]) * (n >= 10)
                    + (second_net - costs["second_cost"]) * (n >= 69))
        fees = 450 * (n >= 10) + 200 * (n >= 41) + 250 * (n >= 69)
        expected = {
            "settled_cash_cents": cash, "trade_receivable_cents": receivable,
            "trade_payable_cents": payable, "trade_date_cash_cents": booked_cash,
            "external_flow_cents": external, "dividend_receivable_cents": equity_div,
            "fund_distribution_receivable_cents": fund_div,
            "fund_distributions_paid_to_date_cents": 2000 * (n >= 56),
            "bond_accrued_cents": accrued,
            "income_paid_today_cents": 7500 * (n == 36) + 2000 * (n == 56) + 30000 * (n == 90),
            "dividends_paid_to_date_cents": 7500 * (n >= 36),
            "coupons_paid_to_date_cents": 30000 * (n == 90),
            "income_earned_today_cents": income - previous_income,
            "income_earned_to_date_cents": income,
            "clean_position_value_cents": clean_positions,
            "remaining_basis_cents": basis, "fees_to_date_cents": fees,
            "realized_to_date_cents": realized, "unrealized_cents": clean_positions - basis,
            "nav_ex_accrual_cents": clean_nav, "nav_including_accrual_cents": nav,
        }
        for k, v in expected.items():
            check(r[k], str(v), f"{method} {day} {k}")
        gross = Fraction(nav, previous + external)
        linked *= gross
        check(r["daily_twr"], return_string(gross - 1), f"{method} {day} daily TWR")
        check(r["linked_twr"], return_string(linked - 1), f"{method} {day} linked TWR")
        for asset, quantity, value, cost in [("EQ", equity_qty, equity_value, equity_basis),
                ("FUND", fund_qty, fund_value, fund_basis), ("BOND", 10000, bond_value, 1000000)]:
            h = holdings_by_key[method, day, asset]
            for k, v in [("quantity", quantity), ("clean_value_cents", value), ("basis_cents", cost)]:
                check(h[k], str(v), f"{method} {day} {asset} {k}")
        econ = (cash, nav, income, return_string(linked - 1))
        if day in economics_by_day:
            check(econ, economics_by_day[day], f"{day} lot-method economic invariance")
        else:
            economics_by_day[day] = econ
        if n in [1, 10, 22, 34, 36, 49, 56, 64, 69, 90]:
            anchors.append({"method": method, "date": day, "nav_cents": nav,
                            "cash_cents": cash, "income_earned_cents": income,
                            "equity_basis_cents": equity_basis,
                            "realized_cents": realized, "linked_twr": return_string(linked - 1)})
        previous, previous_income = nav, income

expected_final_lots = {
    "FIFO": {"B": (25, 150000), "C": (100, 500000), "N": (20, 110200)},
    "LIFO": {"A": (60, 240000), "B": (80, 480000), "C": (5, 25000)},
    "HIFO": {"A": (60, 240000), "C": (85, 425000)},
    "SPECIFIC": {"A": (20, 80000), "B": (80, 480000), "C": (40, 200000), "N": (5, 27550)},
}
for method, expected in expected_final_lots.items():
    observed = {r["lot"]: (int(r["quantity"]), int(r["remaining_basis_cents"])) for r in lots
                if r["method"] == method and r["date"] == "2025-03-31" and r["asset"] == "EQ"}
    check(observed, expected, f"{method} final equity lots")

initial_equity_lots = {"A": (30, 240000), "B": (40, 480000), "C": (50, 500000)}
after_first_sale = {
    "FIFO": {"B": (25, 300000), "C": (50, 500000)},
    "LIFO": {"A": (30, 240000), "B": (40, 480000), "C": (5, 50000)},
    "HIFO": {"A": (30, 240000), "C": (45, 450000)},
    "SPECIFIC": {"A": (10, 80000), "B": (40, 480000), "C": (25, 250000)},
}
acquired = {"A": "2023-01-09", "B": "2023-08-10", "C": "2024-06-14",
            "N": "2025-02-10", "F": "2023-01-09", "D": "2024-09-30", "R": "2025-02-25"}
lot_keys = [(r["method"], r["date"], r["asset"], r["lot"]) for r in lots]
check(len(set(lot_keys)), len(lots), "no duplicate daily lot records")
expected_lot_count = 0
for method in methods:
    for n in range(1, 91):
        day = str(date(2024, 12, 31) + timedelta(days=n))
        if n >= 69:
            equity_lots = dict(expected_final_lots[method])
        else:
            stage = initial_equity_lots if n < 10 else after_first_sale[method]
            equity_lots = {lot: (q * (2 if n >= 34 else 1), b) for lot, (q, b) in stage.items()}
            if n >= 41:
                equity_lots["N"] = (20, 110200)
        expected_lots = [("EQ", lot, acquired[lot], q, b) for lot, (q, b) in equity_lots.items()]
        expected_lots += [("FUND", "F", acquired["F"], 100, 200000),
                          ("BOND", "D", acquired["D"], 10000, 1000000)]
        if n >= 56:
            expected_lots += [("FUND", "R", acquired["R"], 1, 2000)]
        observed_lots = [(r["asset"], r["lot"], r["acquired"], int(r["quantity"]), int(r["remaining_basis_cents"]))
                         for r in lots if r["method"] == method and r["date"] == day]
        check(sorted(observed_lots), sorted(expected_lots), f"{method} {day} all dated acquisition lots")
        expected_lot_count += len(expected_lots)
check(len(lots), expected_lot_count, "all lot record coverage")

disposal_plans = {
    ("FIFO", "2025-01-10"): [("A", 30, 240000), ("B", 15, 180000)],
    ("LIFO", "2025-01-10"): [("C", 45, 450000)],
    ("HIFO", "2025-01-10"): [("B", 40, 480000), ("C", 5, 50000)],
    ("SPECIFIC", "2025-01-10"): [("C", 25, 250000), ("A", 20, 160000)],
    ("FIFO", "2025-03-10"): [("B", 25, 150000)],
    ("LIFO", "2025-03-10"): [("N", 20, 110200), ("C", 5, 25000)],
    ("HIFO", "2025-03-10"): [("N", 20, 110200), ("C", 5, 25000)],
    ("SPECIFIC", "2025-03-10"): [("N", 15, 82650), ("C", 10, 50000)],
}
expected_disposals = []
for (method, day), plan in disposal_plans.items():
    unit_net = 10990 if day == "2025-01-10" else 5790
    expected_disposals += [(method, day, lot, q, unit_net * q, basis, unit_net * q - basis)
                           for lot, q, basis in plan]
observed_disposals = [(r["method"], r["date"], r["lot"], int(r["quantity"]), int(r["net_proceeds_cents"]),
                       int(r["basis_cents"]), int(r["realized_cents"])) for r in load_csv("disposals.csv")]
check(sorted(observed_disposals), sorted(expected_disposals), "all 14 lot disposal allocations")
check(economics_by_day["2025-03-31"][:3], (2966600, 5000050, 24335), "final cash/NAV/earned income")

receipt = {
    "scope": "Independent fixed-scenario arithmetic review, not production engine qualification or real external reconciliation",
    "method": "Closed-form daily states, manually derived lot allocations, exact Fraction return linking; no generator or production imports",
    "checks_passed": CHECKS,
    "days_checked": 90, "method_books": 4, "daily_lot_rows_checked": len(lots), "disposal_rows_checked": 14,
    "closing_cash_cents": 2966600, "closing_nav_cents": 5000050,
    "closing_earned_income_cents": 24335,
    "closing_linked_twr": economics_by_day["2025-03-31"][3],
    "anchors": anchors,
    "reviewed_input_hashes": {f: hashlib.sha256((DATA / f).read_bytes()).hexdigest()
                              for f in ["opening.json", "activity.json", "daily.csv", "holdings.csv", "lots.csv", "disposals.csv"]},
}
(HERE / "independent-checks.json").write_text(json.dumps(receipt, indent=2) + "\n")
print(json.dumps({k: v for k, v in receipt.items() if k not in ["anchors", "reviewed_input_hashes"]}, indent=2))
