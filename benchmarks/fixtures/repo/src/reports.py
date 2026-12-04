"""Daily revenue rollup and summary reporting."""

from collections import defaultdict


def summarize_by_currency(records: list[dict[str, int | str]]) -> dict[str, int]:
    totals: dict[str, int] = defaultdict(int)
    for rec in records:
        currency = str(rec.get("currency", "USD")).upper()
        amount = int(rec.get("amount_cents", 0))
        totals[currency] += amount
    return dict(sorted(totals.items()))


def format_currency_line(currency: str, amount_cents: int) -> str:
    sign = "-" if amount_cents < 0 else ""
    whole, frac = divmod(abs(amount_cents), 100)
    return f"{currency} {sign}{whole}.{frac:02d}"
