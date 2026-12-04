"""Order lifecycle state transitions and validation."""

VALID_TRANSITIONS: dict[str, set[str]] = {
    "draft": {"submitted", "cancelled"},
    "submitted": {"paid", "cancelled"},
    "paid": {"fulfilled", "refunded"},
    "fulfilled": {"refunded"},
    "cancelled": set(),
    "refunded": set(),
}


def can_transition(current_state: str, next_state: str) -> bool:
    allowed = VALID_TRANSITIONS.get(current_state)
    return allowed is not None and next_state in allowed


def transition_order(order: dict[str, str], next_state: str) -> dict[str, str]:
    current = order.get("state", "draft")
    if not can_transition(current, next_state):
        raise ValueError(f"Invalid transition: {current} -> {next_state}")
    return {**order, "state": next_state}
