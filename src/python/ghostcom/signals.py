"""Decoding helpers for serial signal state.

The wire structures are deliberately raw mirrors of the driver's. These
turn them into something printable without changing them.
"""

from __future__ import annotations

from ._wire import (
    GCOM_CHANGED_BAUD,
    GCOM_CHANGED_BREAK,
    GCOM_CHANGED_CHARS,
    GCOM_CHANGED_COM_CLOSE,
    GCOM_CHANGED_COM_OPEN,
    GCOM_CHANGED_DTR,
    GCOM_CHANGED_HANDFLOW,
    GCOM_CHANGED_LINE_CTRL,
    GCOM_CHANGED_RTS,
    GCOM_CHANGED_WAIT_MASK,
    GcomSignalState,
)

__all__ = ["changed_names", "parity_name", "stop_bits_name", "summary", "to_dict"]

# Fixed order, not bit order, so output is stable and diffable.
_FLAGS = [
    (GCOM_CHANGED_BAUD, "baud"),
    (GCOM_CHANGED_LINE_CTRL, "line-ctrl"),
    (GCOM_CHANGED_DTR, "dtr"),
    (GCOM_CHANGED_RTS, "rts"),
    (GCOM_CHANGED_BREAK, "break"),
    (GCOM_CHANGED_HANDFLOW, "handflow"),
    (GCOM_CHANGED_CHARS, "chars"),
    (GCOM_CHANGED_WAIT_MASK, "wait-mask"),
    (GCOM_CHANGED_COM_OPEN, "com-open"),
    (GCOM_CHANGED_COM_CLOSE, "com-close"),
]

_PARITY = {0: "none", 1: "odd", 2: "even", 3: "mark", 4: "space"}
_STOP_BITS = {0: "1", 1: "1.5", 2: "2"}


def changed_names(mask: int) -> list[str]:
    """Every ``GCOM_CHANGED_*`` flag set in ``mask``, as short names.

    Note the driver's mask is approximate: a single ``SetCommState``
    from the COM side produces several notifications, and a parity
    change can arrive flagged ``baud``. The full snapshot in each
    record is the reliable part.
    """
    return [name for bit, name in _FLAGS if mask & bit]


def parity_name(value: int) -> str:
    """Human name for a parity code."""
    return _PARITY.get(value, "?")


def stop_bits_name(value: int) -> str:
    """Human name for a stop-bits code."""
    return _STOP_BITS.get(value, "?")


def summary(state: GcomSignalState) -> str:
    """One-line summary of a snapshot, for humans."""
    changed = ",".join(changed_names(state.changed_mask)) or "-"
    parity = parity_name(state.parity)[:1]
    return (
        f"#{state.sequence_number} [{changed}] {state.baud_rate} "
        f"{state.data_bits}{parity}{stop_bits_name(state.stop_bits)} "
        f"dtr={int(bool(state.dtr_state))} rts={int(bool(state.rts_state))} "
        f"break={int(bool(state.break_state))}"
    )


def to_dict(state: GcomSignalState) -> dict:
    """A JSON-friendly view of a snapshot."""
    return {
        "seq": state.sequence_number,
        "changed": changed_names(state.changed_mask),
        "baud": state.baud_rate,
        "dataBits": state.data_bits,
        "parity": parity_name(state.parity),
        "stopBits": stop_bits_name(state.stop_bits),
        "dtr": bool(state.dtr_state),
        "rts": bool(state.rts_state),
        "break": bool(state.break_state),
        "waitMask": state.wait_mask,
    }
