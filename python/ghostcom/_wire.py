"""Wire protocol structures.

Hand-kept mirror of ``driver/windows/src/ioctls.h``, which is the canonical
definition. The Rust copies live at ``node/addon/src/wire.rs`` and
``rust/src/wire.rs``; a change to any of them must be applied to all.

Every structure here is naturally aligned, matching the C compiler's
default layout, so ``ctypes.Structure`` (which also uses native
alignment) lays them out identically. Do **not** switch these to
``_pack_ = 1`` — that would silently diverge from the driver.

The size assertions at the bottom are the cheap half of a protocol sync
check: if this file drifts from the driver's headers, importing the
package fails loudly instead of misparsing every field.
"""

from __future__ import annotations

import ctypes

# Protocol version this binding is written against. The driver reports
# its own; a major mismatch is refused rather than guessed at.
GCOM_PROTOCOL_VERSION_MAJOR = 1
GCOM_PROTOCOL_VERSION_MINOR = 1

# The driver's hard cap on simultaneous ports (GCOM_MAX_PORTS).
MAX_PORTS = 64

u8 = ctypes.c_uint8
u32 = ctypes.c_uint32
i32 = ctypes.c_int32
u16 = ctypes.c_uint16


class GcomCreatePortRequest(ctypes.Structure):
    """Request payload for "create port"."""

    # flags: GCOM_CREATE_FLAG_* (protocol 1.1); a 1.0 driver ignores it.
    _fields_ = [("port_number", u32), ("flags", u32)]


# The creating control handle owns the port until a companion handle opens
# it; if that control handle closes first, the driver destroys the port.
GCOM_CREATE_FLAG_OWNED_BY_HANDLE = 0x00000001


class GcomCreatePortResponse(ctypes.Structure):
    """Response payload for "create port"."""

    _fields_ = [
        ("port_number", u32),
        ("companion_index", u32),
    ]


class GcomDestroyPortRequest(ctypes.Structure):
    """Request payload for "destroy port"."""

    _fields_ = [("companion_index", u32)]


class GcomPortInfo(ctypes.Structure):
    """Per-port status, returned by "list ports"."""

    _fields_ = [
        ("port_number", u32),
        ("companion_index", u32),
        # BOOLEAN widened to u32 for alignment, as in the driver.
        ("com_side_open", u32),
        ("companion_side_open", u32),
    ]


class GcomListPortsHeader(ctypes.Structure):
    """Header for "list ports"; followed by ``count`` entries."""

    _fields_ = [("count", u32)]


class GcomVersionInfo(ctypes.Structure):
    """Driver version response."""

    _fields_ = [
        ("major", u16),
        ("minor", u16),
        ("patch", u16),
        ("protocol_major", u16),
        ("protocol_minor", u16),
        ("_reserved", u16),
    ]


class GcomSignalState(ctypes.Structure):
    """Complete signal state snapshot.

    Mirrors the driver's ``GCOM_SIGNAL_STATE`` exactly.
    """

    _fields_ = [
        ("sequence_number", u32),
        ("changed_mask", u32),
        # Serial line configuration, set by the COM-side application.
        ("baud_rate", u32),
        ("stop_bits", u8),
        ("parity", u8),
        ("data_bits", u8),
        ("_pad0", u8),
        # Modem control lines.
        ("dtr_state", u32),
        ("rts_state", u32),
        ("break_state", u32),
        # Flow control: SERIAL_HANDFLOW fields.
        ("control_handshake", u32),
        ("flow_replace", u32),
        ("xon_limit", i32),
        ("xoff_limit", i32),
        # Special characters: SERIAL_CHARS fields.
        ("eof_char", u8),
        ("error_char", u8),
        ("break_char", u8),
        ("event_char", u8),
        ("xon_char", u8),
        ("xoff_char", u8),
        ("_pad1", u8 * 2),
        # The COM side's WaitCommEvent mask.
        ("wait_mask", u32),
    ]


class GcomSetSignals(ctypes.Structure):
    """Payload for "set signals"."""

    _fields_ = [
        ("dtr_state", u32),
        ("rts_state", u32),
    ]


class GcomInjectErrors(ctypes.Structure):
    """Payload for "inject RX errors".

    ``error_mask`` is OR-ed ``SERIAL_ERROR_*`` bits; it is latched into
    the port pair's pending-errors field and consumed by the COM side's
    next ``ClearCommError`` / ``IOCTL_SERIAL_GET_COMMSTATUS``.

    ``fire_event_mask`` is OR-ed ``SERIAL_EV_*`` bits to additionally
    fire via ``WaitCommEvent``.
    """

    _fields_ = [
        ("error_mask", u32),
        ("fire_event_mask", u32),
    ]


class GcomSetDropPolicy(ctypes.Structure):
    """Payload for "set RX drop policy".

    ``max_rx_queued`` caps the companion-to-COM fill level; overflow is
    dropped silently from the writer's perspective but latches
    ``SERIAL_ERROR_QUEUEOVERRUN`` and fires ``SERIAL_EV_ERR`` for the
    reader. 0 disables the policy (the default: blocking backpressure).
    """

    _fields_ = [("max_rx_queued", u32)]


# ── ChangedMask bits ──────────────────────────────────────────

GCOM_CHANGED_BAUD = 0x0001
GCOM_CHANGED_LINE_CTRL = 0x0002
GCOM_CHANGED_DTR = 0x0004
GCOM_CHANGED_RTS = 0x0008
GCOM_CHANGED_BREAK = 0x0010
GCOM_CHANGED_HANDFLOW = 0x0020
GCOM_CHANGED_CHARS = 0x0040
GCOM_CHANGED_WAIT_MASK = 0x0080
GCOM_CHANGED_COM_OPEN = 0x0100
GCOM_CHANGED_COM_CLOSE = 0x0200

# ── SERIAL_ERROR_* / SERIAL_EV_* (from ntddser.h) ─────────────
#
# Kernel values, verified against
# Windows Kits/10/Include/10.0.26100.0/shared/ntddser.h lines 385-389.
#
# These are NOT the Win32 CE_* values that ClearCommError() reports;
# the serial class translates, and the orderings differ:
#
#   SERIAL_ERROR_BREAK        0x01  ->  CE_BREAK      0x10
#   SERIAL_ERROR_FRAMING      0x02  ->  CE_FRAME      0x08
#   SERIAL_ERROR_OVERRUN      0x04  ->  CE_OVERRUN    0x02
#   SERIAL_ERROR_QUEUEOVERRUN 0x08  ->  CE_RXOVER     0x01
#   SERIAL_ERROR_PARITY       0x10  ->  CE_RXPARITY   0x04
#
# This block used to hold the CE_* numbers, so inject_errors(framing=True)
# actually injected a queue overrun. Do not "simplify" these to match the
# CE_* names quoted in the Win32-facing docstrings.

SERIAL_ERROR_BREAK = 0x0001
SERIAL_ERROR_FRAMING = 0x0002
SERIAL_ERROR_OVERRUN = 0x0004
SERIAL_ERROR_QUEUEOVERRUN = 0x0008
SERIAL_ERROR_PARITY = 0x0010

SERIAL_EV_RXCHAR = 0x0001
SERIAL_EV_RXFLAG = 0x0002
SERIAL_EV_TXEMPTY = 0x0004
SERIAL_EV_CTS = 0x0008
SERIAL_EV_DSR = 0x0010
SERIAL_EV_RLSD = 0x0020
SERIAL_EV_BREAK = 0x0040
SERIAL_EV_ERR = 0x0080
SERIAL_EV_RING = 0x0100


# ── Protocol sync guard ───────────────────────────────────────
#
# These sizes come from the driver's C structs. If ctypes lays anything
# out differently — a mistyped field, a missing pad, an accidental
# _pack_ — the numbers move and importing this module fails, instead of
# every field silently reading garbage.

_EXPECTED_SIZES = {
    GcomCreatePortRequest: 8,
    GcomCreatePortResponse: 8,
    GcomDestroyPortRequest: 4,
    GcomPortInfo: 16,
    GcomListPortsHeader: 4,
    GcomVersionInfo: 12,
    GcomSignalState: 56,
    GcomSetSignals: 8,
    GcomInjectErrors: 8,
    GcomSetDropPolicy: 4,
}

_mismatches = [
    f"{cls.__name__}: {ctypes.sizeof(cls)} bytes, expected {expected}"
    for cls, expected in _EXPECTED_SIZES.items()
    if ctypes.sizeof(cls) != expected
]
if _mismatches:  # pragma: no cover - a build-time invariant
    raise RuntimeError(
        "GhostCOM wire structures do not match the driver's protocol:\n  "
        + "\n  ".join(_mismatches)
        + "\nThis binding was built against a different ioctls.h."
    )
