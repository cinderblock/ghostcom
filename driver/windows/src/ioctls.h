/*
 * ioctls.h — IOCTL codes and shared data structures.
 *
 * This header defines the protocol between the kernel driver and
 * user-mode code. Both the driver and the Rust addon must agree on
 * these definitions exactly.
 *
 * IMPORTANT: Any change here must be mirrored in node/addon/src/wire.rs,
 * rust/src/wire.rs, python/ghostcom/_wire.py and go/wire.go.
 */

#pragma once

#include <ntddser.h>  /* For SERIAL_* constants */

/* ── Device type ──────────────────────────────────────────────── */

#define GCOM_DEVICE_TYPE  0x8001

/* ── Control device IOCTLs ────────────────────────────────────── */

/* Create a new virtual COM port pair (COM device + companion). */
#define IOCTL_GCOM_CREATE_PORT \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x800, METHOD_BUFFERED, FILE_WRITE_ACCESS)

/* Destroy an existing virtual COM port pair. */
#define IOCTL_GCOM_DESTROY_PORT \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x801, METHOD_BUFFERED, FILE_WRITE_ACCESS)

/* List all active virtual COM port pairs. */
#define IOCTL_GCOM_LIST_PORTS \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x802, METHOD_BUFFERED, FILE_READ_ACCESS)

/* Query driver version. */
#define IOCTL_GCOM_GET_VERSION \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x803, METHOD_BUFFERED, FILE_READ_ACCESS)

/* ── Companion device IOCTLs ──────────────────────────────────── */

/*
 * Wait for a signal change on the COM side (overlapped).
 *
 * The driver holds this IRP until any serial configuration or
 * control signal changes on the COM side, then completes it with
 * a GCOM_SIGNAL_STATE payload.
 *
 * The user-mode caller should immediately re-issue this IOCTL
 * after processing the result.
 */
#define IOCTL_GCOM_WAIT_SIGNAL_CHANGE \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x810, METHOD_BUFFERED, FILE_READ_ACCESS)

/* Get current signal state snapshot (synchronous). */
#define IOCTL_GCOM_GET_SIGNALS \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x811, METHOD_BUFFERED, FILE_READ_ACCESS)

/* Set companion-side output signals (DTR, RTS). */
#define IOCTL_GCOM_SET_SIGNALS \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x812, METHOD_BUFFERED, FILE_WRITE_ACCESS)

/*
 * Inject RX errors that the COM-side app will observe on its next
 * IOCTL_SERIAL_GET_COMMSTATUS and (if the matching wait mask bits
 * are set) on a WaitCommEvent completion.
 *
 * Used to test application-level error handling without needing
 * actual buggy hardware.  Error flags are latched; the COM side
 * reads and clears them atomically via GET_COMMSTATUS.
 */
#define IOCTL_GCOM_INJECT_RX_ERRORS \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x813, METHOD_BUFFERED, FILE_WRITE_ACCESS)

/*
 * Configure the RX drop policy.  When MaxRxQueued > 0, companion
 * writes that would push CompanionToCom past MaxRxQueued bytes
 * drop the excess and latch SERIAL_ERROR_QUEUEOVERRUN.  This
 * emulates a receiver whose software buffer cannot keep up with
 * inbound data.  MaxRxQueued == 0 disables the policy (default).
 */
#define IOCTL_GCOM_SET_DROP_POLICY \
    CTL_CODE(GCOM_DEVICE_TYPE, 0x814, METHOD_BUFFERED, FILE_WRITE_ACCESS)


/* ── Data structures ──────────────────────────────────────────── */

#pragma pack(push, 1)

/*
 * Request for IOCTL_GCOM_CREATE_PORT.
 *
 * Flags arrived in protocol 1.1. The driver still accepts the 1.0
 * request (PortNumber alone, 4 bytes) and treats it as Flags = 0, and a
 * 1.0 driver reads only PortNumber, so either side may be older.
 */
typedef struct _GCOM_CREATE_PORT_REQUEST {
    ULONG PortNumber;         /* 0 = auto-assign */
    ULONG Flags;              /* GCOM_CREATE_FLAG_* */
} GCOM_CREATE_PORT_REQUEST, *PGCOM_CREATE_PORT_REQUEST;

#define GCOM_CREATE_PORT_REQUEST_V1_0_SIZE  sizeof(ULONG)

/*
 * The control handle that sent the create owns the port until a
 * companion handle opens it; from then on the companion handle does
 * (closing it destroys the port, as before). If the owning control
 * handle closes first (the creating process exited or was killed
 * between create and open), the driver destroys the port.
 *
 * Without the flag a port persists until IOCTL_GCOM_DESTROY_PORT or a
 * companion close, which is what `ghostcom create` relies on.
 */
#define GCOM_CREATE_FLAG_OWNED_BY_HANDLE  0x00000001
#define GCOM_CREATE_FLAGS_VALID           GCOM_CREATE_FLAG_OWNED_BY_HANDLE

/* Response for IOCTL_GCOM_CREATE_PORT. */
typedef struct _GCOM_CREATE_PORT_RESPONSE {
    ULONG PortNumber;         /* Assigned COM port number */
    ULONG CompanionIndex;     /* Companion device index */
} GCOM_CREATE_PORT_RESPONSE, *PGCOM_CREATE_PORT_RESPONSE;

/* Request for IOCTL_GCOM_DESTROY_PORT. */
typedef struct _GCOM_DESTROY_PORT_REQUEST {
    ULONG CompanionIndex;
} GCOM_DESTROY_PORT_REQUEST, *PGCOM_DESTROY_PORT_REQUEST;

/* Per-port info in list response. */
typedef struct _GCOM_PORT_INFO {
    ULONG PortNumber;
    ULONG CompanionIndex;
    ULONG ComSideOpen;        /* BOOLEAN as ULONG */
    ULONG CompanionSideOpen;  /* BOOLEAN as ULONG */
} GCOM_PORT_INFO, *PGCOM_PORT_INFO;

/* Header for IOCTL_GCOM_LIST_PORTS response. */
typedef struct _GCOM_LIST_PORTS_HEADER {
    ULONG Count;
} GCOM_LIST_PORTS_HEADER, *PGCOM_LIST_PORTS_HEADER;

/*
 * Driver version info + protocol version.
 *
 * The protocol version allows the addon to verify it is compatible
 * with the driver's IOCTL interface. If the major protocol version
 * differs, the addon should refuse to operate.
 */
#define GCOM_PROTOCOL_VERSION_MAJOR 1
#define GCOM_PROTOCOL_VERSION_MINOR 1  /* 1.1: GCOM_CREATE_PORT_REQUEST.Flags */

typedef struct _GCOM_VERSION_INFO {
    USHORT Major;             /* Driver version major */
    USHORT Minor;             /* Driver version minor */
    USHORT Patch;             /* Driver version patch */
    USHORT ProtocolMajor;     /* IOCTL protocol major version */
    USHORT ProtocolMinor;     /* IOCTL protocol minor version */
    USHORT Reserved;
} GCOM_VERSION_INFO, *PGCOM_VERSION_INFO;

/*
 * Complete signal state snapshot.
 *
 * Returned by IOCTL_GCOM_GET_SIGNALS and IOCTL_GCOM_WAIT_SIGNAL_CHANGE.
 */
typedef struct _GCOM_SIGNAL_STATE {
    ULONG SequenceNumber;     /* Monotonic counter */
    ULONG ChangedMask;        /* Bitmask of changes */

    /* Serial line configuration */
    ULONG BaudRate;
    UCHAR StopBits;           /* STOP_BIT_1, STOP_BIT_1_5, STOP_BIT_2 */
    UCHAR Parity;             /* NO_PARITY, ODD_PARITY, etc. */
    UCHAR DataBits;           /* 5, 6, 7, 8 */
    UCHAR _Pad0;

    /* Modem control lines (set by COM side) */
    ULONG DtrState;           /* BOOLEAN as ULONG */
    ULONG RtsState;           /* BOOLEAN as ULONG */
    ULONG BreakState;         /* BOOLEAN as ULONG */

    /* Flow control: SERIAL_HANDFLOW */
    ULONG ControlHandShake;
    ULONG FlowReplace;
    LONG  XonLimit;
    LONG  XoffLimit;

    /* Special chars: SERIAL_CHARS */
    UCHAR EofChar;
    UCHAR ErrorChar;
    UCHAR BreakChar;
    UCHAR EventChar;
    UCHAR XonChar;
    UCHAR XoffChar;
    UCHAR _Pad1[2];

    /* COM-side WaitCommEvent mask */
    ULONG WaitMask;
} GCOM_SIGNAL_STATE, *PGCOM_SIGNAL_STATE;

/* Payload for IOCTL_GCOM_SET_SIGNALS. */
typedef struct _GCOM_SET_SIGNALS {
    ULONG DtrState;           /* BOOLEAN as ULONG */
    ULONG RtsState;           /* BOOLEAN as ULONG */
} GCOM_SET_SIGNALS, *PGCOM_SET_SIGNALS;

/*
 * Payload for IOCTL_GCOM_INJECT_RX_ERRORS.
 *
 * ErrorMask is OR-ed of SERIAL_ERROR_* bits from ntddser.h:
 *   SERIAL_ERROR_BREAK        (0x01) line break detected
 *   SERIAL_ERROR_FRAMING      (0x02) framing error
 *   SERIAL_ERROR_OVERRUN      (0x04) UART FIFO overrun (byte lost)
 *   SERIAL_ERROR_QUEUEOVERRUN (0x08) driver-queue overflow (bytes lost)
 *   SERIAL_ERROR_PARITY       (0x10) parity mismatch
 *
 * These are the KERNEL values and they are NOT the Win32 CE_* values a
 * COM-side app sees from ClearCommError(). The serial class translates
 * between the two namespaces, and the orderings differ:
 *
 *   SERIAL_ERROR_BREAK        0x01  ->  CE_BREAK      0x10
 *   SERIAL_ERROR_FRAMING      0x02  ->  CE_FRAME      0x08
 *   SERIAL_ERROR_OVERRUN      0x04  ->  CE_OVERRUN    0x02
 *   SERIAL_ERROR_QUEUEOVERRUN 0x08  ->  CE_RXOVER     0x01
 *   SERIAL_ERROR_PARITY       0x10  ->  CE_RXPARITY   0x04
 *
 * Only OVERRUN/CE_OVERRUN share a value, which is what makes getting
 * this wrong so easy to miss. This comment block previously listed the
 * CE_* numbers under the SERIAL_ERROR_* names; every binding copied
 * them, so asking for a framing error actually injected a queue
 * overrun. Verified against
 * Windows Kits/10/Include/10.0.26100.0/shared/ntddser.h lines 385-389.
 *
 * FireEventMask is OR-ed of SERIAL_EV_* bits that should also be
 * delivered via WaitCommEvent (typically SERIAL_EV_ERR and/or
 * SERIAL_EV_BREAK); the driver masks this against the COM side's
 * current wait mask before completing any pending WAIT_ON_MASK IRP.
 */
typedef struct _GCOM_INJECT_ERRORS {
    ULONG ErrorMask;
    ULONG FireEventMask;
} GCOM_INJECT_ERRORS, *PGCOM_INJECT_ERRORS;

/*
 * Payload for IOCTL_GCOM_SET_DROP_POLICY.
 *
 * MaxRxQueued: maximum bytes allowed in the CompanionToCom ring
 * (the COM-side's RX queue) before companion writes start dropping
 * the excess and latching SERIAL_ERROR_QUEUEOVERRUN.  0 disables.
 */
typedef struct _GCOM_SET_DROP_POLICY {
    ULONG MaxRxQueued;
} GCOM_SET_DROP_POLICY, *PGCOM_SET_DROP_POLICY;

#pragma pack(pop)


/* ── ChangedMask bit definitions ──────────────────────────────── */

#define GCOM_CHANGED_BAUD       0x0001
#define GCOM_CHANGED_LINE_CTRL  0x0002
#define GCOM_CHANGED_DTR        0x0004
#define GCOM_CHANGED_RTS        0x0008
#define GCOM_CHANGED_BREAK      0x0010
#define GCOM_CHANGED_HANDFLOW   0x0020
#define GCOM_CHANGED_CHARS      0x0040
#define GCOM_CHANGED_WAIT_MASK  0x0080
#define GCOM_CHANGED_COM_OPEN   0x0100
#define GCOM_CHANGED_COM_CLOSE  0x0200
