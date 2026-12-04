"""Billing calculations and invoice formatting."""

from dataclasses import dataclass


@dataclass(frozen=True)
class LineItem:
    sku: str
    unit_cents: int
    quantity: int = 1

    @property
    def subtotal_cents(self) -> int:
        return self.unit_cents * self.quantity


def compute_invoice_total(items: list[LineItem], tax_bps: int = 825) -> dict[str, int]:
    subtotal = sum(item.subtotal_cents for item in items)
    tax = (subtotal * tax_bps + 5_000) // 10_000
    return {
        "subtotal_cents": subtotal,
        "tax_cents": tax,
        "total_cents": subtotal + tax,
    }
