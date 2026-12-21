/*
 * driver.h — Master header for the GhostCOM virtual COM port driver.
 *
 * KMDF virtual serial port driver that creates COM port / companion
 * device pairs. External applications open the COM port; the GhostCOM
 * native addon opens the companion device. Data and signals flow
 * between them through the driver.
 */

#pragma once

/* ── Windows / WDK headers ────────────────────────────────────── */

/* Ensure KMDF version is defined before including WDF headers. */
#ifndef KMDF_VERSION_MAJOR
#define KMDF_VERSION_MAJOR 1
#endif
#ifndef KMDF_VERSION_MINOR
#define KMDF_VERSION_MINOR 33
#endif

#include <ntddk.h>
#include <wdf.h>
#include <wdmsec.h>        /* SDDL_DEVOBJ_* security descriptors */
#include <ntddser.h>       /* Serial IOCTL definitions */
#include <ntstrsafe.h>     /* Safe string functions */

#include "ioctls.h"
#include "ringbuf.h"

/* ── Missing serial constants ────────────────────────────────── */
/* These are hardware register bit definitions not always in ntddser.h */

#ifndef SERIAL_MCR_DTR
#define SERIAL_MCR_DTR  0x01
#endif
#ifndef SERIAL_MCR_RTS
#define SERIAL_MCR_RTS  0x02
#endif

/* ── Pool tag ─────────────────────────────────────────────────── */

#define GCOM_POOL_TAG  'mocG'   /* 'Gcom' reversed for little-endian */

/* ── Limits ───────────────────────────────────────────────────── */

#define GCOM_MAX_PORTS              64
#define GCOM_RING_BUFFER_SIZE       (64 * 1024)  /* 64 KB per direction */

/* ── Version ──────────────────────────────────────────────────── */

#define GCOM_VERSION_MAJOR  0
#define GCOM_VERSION_MINOR  1
#define GCOM_VERSION_PATCH  0

/* ── Forward declarations ─────────────────────────────────────── */

typedef struct _GCOM_PORT_PAIR   GCOM_PORT_PAIR,   *PGCOM_PORT_PAIR;
typedef struct _GCOM_DEVICE_CTX  GCOM_DEVICE_CTX,  *PGCOM_DEVICE_CTX;

/*
 * Identification description passed via the FDO's default child list.
 * Size used in both WDF_CHILD_LIST_CONFIG_INIT (driver.c) and
 * WDF_CHILD_IDENTIFICATION_DESCRIPTION_HEADER_INIT (comport.c) MUST
 * agree — WDF memcpys this many bytes when the child is reported.
 */
typedef struct _GCOM_CHILD_ID {
    WDF_CHILD_IDENTIFICATION_DESCRIPTION_HEADER Header;
    ULONG PortNumber;
} GCOM_CHILD_ID, *PGCOM_CHILD_ID;

/*
 * Sentinel value stored in Ports[] to reserve a slot during port pair
 * creation.  All table scans must use GCOM_PORT_IS_VALID() before
 * dereferencing a Ports[] entry.
 */
#define GCOM_PORT_RESERVED  ((PGCOM_PORT_PAIR)(ULONG_PTR)1)
#define GCOM_PORT_IS_VALID(p) ((p) != NULL && (p) != GCOM_PORT_RESERVED)

/* ── Port pair — one COM device + one companion device ────────── */

typedef struct _GCOM_PORT_PAIR {
    /* Identification */
    ULONG               PortNumber;       /* COM port number (e.g., 10) */
    ULONG               CompanionIndex;   /* Companion device index */
    volatile LONG        Active;

    /* Device objects */
    WDFDEVICE            ComDevice;        /* The serial port device (control device) */
    WDFDEVICE            CompanionDevice;  /* The companion device */
    WDFDEVICE            PnpPdo;           /* Shadow PDO for Device Manager visibility */

    /* Symbolic link names */
    UNICODE_STRING       ComSymLink;       /* \\GLOBAL??\\COM<N> */
    UNICODE_STRING       CompSymLink;      /* \\GLOBAL??\\GCOM<N> */

    /* Open state */
    volatile LONG        ComSideOpen;
    volatile LONG        CompanionSideOpen;

    /*
     * Control-device file object that owns this pair until a companion
     * opens it (GCOM_CREATE_FLAG_OWNED_BY_HANDLE), else NULL. Cleared
     * atomically by the first companion open; claimed atomically by the
     * owner's EvtFileCleanup, which then destroys the pair. Whichever
     * exchange wins decides. Only ever compared, never dereferenced.
     */
    PVOID volatile       OwnerFile;

    /* Ring buffers */
    GCOM_RING_BUFFER     ComToCompanion;   /* COM writes → companion reads */
    GCOM_RING_BUFFER     CompanionToCom;   /* Companion writes → COM reads */

    /* Pending I/O queues */
    WDFQUEUE             ComReadQueue;     /* Pending COM-side reads */
    WDFQUEUE             ComWriteQueue;    /* Pending COM-side writes (when ring full) */
    WDFQUEUE             CompReadQueue;    /* Pending companion reads */
    WDFQUEUE             CompWriteQueue;   /* Pending companion writes (when ring full) */

    /* Signal state (COM side configuration) */
    GCOM_SIGNAL_STATE    SignalState;
    WDFSPINLOCK          SignalLock;

    /* Data lock — serializes all ring buffer operations across both sides. */
    WDFSPINLOCK          DataLock;

    /* Companion-side output signals (null-modem crossover) */
    BOOLEAN              CompDtr;          /* Companion DTR → COM sees DSR+DCD */
    BOOLEAN              CompRts;          /* Companion RTS → COM sees CTS */

    /* Pending signal wait queue (companion side) */
    WDFQUEUE             SignalWaitQueue;

    /* COM-side WaitCommEvent queue */
    WDFQUEUE             WaitMaskQueue;

    /*
     * SERIAL_EV_* bits in the wait mask that have happened since the last
     * WaitCommEvent completed (serial.sys's HistoryMask). Protected by
     * SignalLock.
     */
    ULONG                EventHistory;

    /* Serial timeouts (set by COM side). Protected by DataLock. */
    SERIAL_TIMEOUTS      Timeouts;

    /*
     * The COM read being serviced, serial.sys style. Reads queue FIFO
     * in ComReadQueue; the head is retrieved into ComCurrentRead, which
     * accumulates bytes until its COMMTIMEOUTS condition is met (full
     * buffer, first byte, or a total/interval deadline enforced by
     * ComReadTimer). All fields below are protected by DataLock.
     *
     * Outside a DataLock section ComCurrentRead, when set, is always
     * marked cancelable. If WdfRequestUnmarkCancelable reports that a
     * cancel is already under way, ComCurrentReadCancelling is set and
     * the cancel callback completes and clears it.
     */
    WDFREQUEST           ComCurrentRead;
    BOOLEAN              ComCurrentReadCancelable;
    BOOLEAN              ComCurrentReadCancelling;
    UCHAR                ComReadMode;           /* GCOM_READ_MODE_* */
    ULONG                ComReadLength;         /* Requested bytes */
    ULONG                ComReadDone;           /* Bytes copied so far */
    ULONGLONG            ComReadTotalDeadline;  /* Interrupt time; 0 = none */
    ULONGLONG            ComReadIntervalTicks;  /* 100 ns units; 0 = none */
    ULONGLONG            ComReadLastByteTime;   /* Interrupt time */
    WDFTIMER             ComReadTimer;          /* Parented to ComDevice */

    /* Statistics */
    SERIALPERF_STATS     PerfStats;

    /*
     * Injected RX error state — set by IOCTL_GCOM_INJECT_RX_ERRORS,
     * consumed (and cleared) by IOCTL_SERIAL_GET_COMMSTATUS to
     * match real hardware semantics: errors are latched in the
     * LSR and cleared by reading status.  Protected by DataLock.
     */
    ULONG                PendingErrors;
    /*
     * Drop policy — companion writes that would push the
     * CompanionToCom ring past MaxRxQueued bytes drop the excess
     * and set SERIAL_ERROR_QUEUEOVERRUN.  0 = disabled.
     * Protected by DataLock.
     */
    ULONG                MaxRxQueued;

    /* Reference count for safe teardown */
    volatile LONG        RefCount;

    /*
     * Single-shot latch for the teardown path.  Two destroy triggers
     * can fire concurrently:
     *   1. Explicit IOCTL_GCOM_DESTROY_PORT on the Control device.
     *   2. Auto-destroy when the last companion handle closes
     *      (GcomCompEvtFileClose → GcomScheduleDeferredDestroy).
     * Both eventually call GcomPortPairDestroy, which calls
     * WdfObjectDelete on ComDevice/CompanionDevice.  Without a latch
     * the second caller's WdfObjectDelete sees a WDFDEVICE whose
     * underlying DEVICE_OBJECT was just freed by the first caller
     * and bugchecks with 0x3B in nt!IoDeleteDevice.
     *
     * Set atomically via InterlockedCompareExchange(0→1); only the
     * caller that wins the CAS proceeds with the teardown.
     */
    volatile LONG        Destroying;

} GCOM_PORT_PAIR, *PGCOM_PORT_PAIR;


/* ── Driver device context (FDO) ──────────────────────────────── */

typedef struct _GCOM_DEVICE_CTX {
    /* Parent FDO — needed for WdfPdoInitAllocate (shadow PDOs). */
    WDFDEVICE            FdoDevice;

    /* Port pair table */
    PGCOM_PORT_PAIR      Ports[GCOM_MAX_PORTS];
    ULONG                PortCount;
    WDFWAITLOCK           PortTableLock;

    /* Control device */
    WDFDEVICE            ControlDevice;

    /* Next companion index (monotonically increasing) */
    volatile LONG        NextCompanionIndex;

} GCOM_DEVICE_CTX, *PGCOM_DEVICE_CTX;

WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(GCOM_DEVICE_CTX, GcomGetDeviceContext)


/* ── Per-device context for COM / companion devices ──────────── */

typedef struct _GCOM_PORT_DEVICE_CTX {
    PGCOM_PORT_PAIR    PortPair;
    PGCOM_DEVICE_CTX   DevCtx;       /* Back-pointer for auto-cleanup */
    BOOLEAN            IsComSide;    /* TRUE = COM, FALSE = companion */
} GCOM_PORT_DEVICE_CTX, *PGCOM_PORT_DEVICE_CTX;

WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(GCOM_PORT_DEVICE_CTX, GcomGetPortDeviceContext)


/* ── Per-file-object context (to identify COM vs companion) ──── */

typedef enum _GCOM_FILE_TYPE {
    GcomFileTypeControl,
    GcomFileTypeCom,
    GcomFileTypeCompanion,
} GCOM_FILE_TYPE;

typedef struct _GCOM_FILE_CTX {
    GCOM_FILE_TYPE  FileType;
    PGCOM_PORT_PAIR PortPair;       /* NULL for control device files */
} GCOM_FILE_CTX, *PGCOM_FILE_CTX;

WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(GCOM_FILE_CTX, GcomGetFileContext)


/* ── Per-request context for writes ───────────────────────────── */

/*
 * Progress tracking for a write that the ring could not swallow whole.
 *
 * Such a request is pended on the side's write queue and resumed by
 * GcomDrainWritesToRing when the peer reads and frees space.
 * BytesWritten records how much of the caller's buffer already made it
 * into the ring, so the resume starts at the right offset and the
 * request finally completes with the FULL requested count.
 *
 * Why not just complete short? Because a Win32 application calling
 * WriteFile on a COM port is entitled to assume every byte was written
 * — that is what serial.sys does, and what PuTTY, the `serialport` npm
 * package and essentially every other serial app rely on. We used to
 * complete short here, which broke that contract.
 *
 * The companion side previously had a worse variant of the same bug: it
 * completed with the *requested* count while only writing what fit, so
 * the surplus bytes were silently discarded. See ATTEMPTS.md
 * 2026-08-02.
 *
 * WDF recycles request objects without zeroing their context, so the
 * write handlers set BytesWritten to 0 before queueing a request.
 */
typedef struct _GCOM_WRITE_CTX {
    ULONG BytesWritten;
} GCOM_WRITE_CTX, *PGCOM_WRITE_CTX;

WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(GCOM_WRITE_CTX, GcomGetWriteContext)


/* ── Function prototypes: driver.c ────────────────────────────── */

DRIVER_INITIALIZE DriverEntry;
EVT_WDF_DRIVER_DEVICE_ADD             GcomEvtDeviceAdd;
EVT_WDF_DEVICE_D0_ENTRY               GcomEvtDeviceD0Entry;
EVT_WDF_DEVICE_D0_EXIT                GcomEvtDeviceD0Exit;
EVT_WDF_DEVICE_SELF_MANAGED_IO_CLEANUP GcomEvtSelfManagedIoCleanup;

/* ── Function prototypes: control.c ───────────────────────────── */

NTSTATUS GcomControlDeviceCreate(
    _In_ WDFDEVICE ParentDevice,
    _In_ PGCOM_DEVICE_CTX DevCtx
);

VOID GcomControlDeviceInvalidate(VOID);

EVT_WDF_IO_QUEUE_IO_DEVICE_CONTROL GcomControlIoDeviceControl;

/* ── Function prototypes: comport.c ───────────────────────────── */

/*
 * Create the COM port control device with I/O queues.
 *
 * This creates a WDFDEVICE named \Device\GCOMSerial<N> with a
 * symbolic link \DosDevices\COM<N>, default I/O queue dispatching
 * reads/writes/IOCTLs, and manual queues for pending I/O.
 */
NTSTATUS GcomComPortCreate(
    _In_ WDFDRIVER Driver,
    _In_ PGCOM_DEVICE_CTX DevCtx,
    _In_ PGCOM_PORT_PAIR PortPair,
    _In_ ULONG PortNumber
);

VOID GcomComPortDestroy(
    _In_ PGCOM_PORT_PAIR PortPair
);

EVT_WDF_IO_QUEUE_IO_READ           GcomComEvtRead;
EVT_WDF_IO_QUEUE_IO_WRITE          GcomComEvtWrite;
EVT_WDF_IO_QUEUE_IO_DEVICE_CONTROL GcomComEvtIoctl;
EVT_WDF_DEVICE_FILE_CREATE          GcomComEvtFileCreate;
EVT_WDF_FILE_CLEANUP                GcomComEvtFileCleanup;
EVT_WDF_FILE_CLOSE                  GcomComEvtFileClose;

/* COM read modes, decided from COMMTIMEOUTS when a read starts. */
#define GCOM_READ_MODE_GENERAL     0  /* Full buffer, or total/interval timeout */
#define GCOM_READ_MODE_IMMEDIATE   1  /* MAXDWORD/0/0: whatever is buffered now */
#define GCOM_READ_MODE_FIRST_BYTE  2  /* Complete as soon as any byte is in */

/*
 * Serve COM-side reads from the CompanionToCom ring, then resume pended
 * companion writes into the space that frees, until neither makes
 * progress. Caller holds DataLock. Call after anything that adds data to
 * CompanionToCom or queues a COM read.
 */
VOID GcomComPumpLocked(
    _In_ PGCOM_PORT_PAIR PortPair
);

/*
 * Move pended COM writes into the ComToCompanion ring. Caller holds
 * DataLock. Call after anything that frees space in that ring.
 */
VOID GcomComResumeWritesLocked(
    _In_ PGCOM_PORT_PAIR PortPair
);

/*
 * Destroy path: complete the current COM read and stop its timer.
 * PASSIVE_LEVEL, after ComReadQueue has been NULLed under DataLock.
 */
VOID GcomComShutdownReads(
    _In_ PGCOM_PORT_PAIR PortPair
);

/* ── Function prototypes: companion.c ─────────────────────────── */

/*
 * Create the companion control device with I/O queues.
 *
 * This creates a WDFDEVICE named \Device\GCOM<N> with a
 * symbolic link \DosDevices\GCOM<N>.
 */
NTSTATUS GcomCompanionCreate(
    _In_ WDFDRIVER Driver,
    _In_ PGCOM_DEVICE_CTX DevCtx,
    _In_ PGCOM_PORT_PAIR PortPair
);

VOID GcomCompanionDestroy(
    _In_ PGCOM_PORT_PAIR PortPair
);

EVT_WDF_IO_QUEUE_IO_READ           GcomCompEvtRead;
EVT_WDF_IO_QUEUE_IO_WRITE          GcomCompEvtWrite;
EVT_WDF_IO_QUEUE_IO_DEVICE_CONTROL GcomCompEvtIoctl;
EVT_WDF_DEVICE_FILE_CREATE          GcomCompEvtFileCreate;
EVT_WDF_FILE_CLOSE                  GcomCompEvtFileClose;

/* ── Function prototypes: portpair.c ──────────────────────────── */

NTSTATUS GcomPortPairCreate(
    _In_     WDFDRIVER Driver,
    _In_     PGCOM_DEVICE_CTX DevCtx,
    _In_     ULONG RequestedPortNumber,
    _In_opt_ WDFFILEOBJECT OwnerFile,    /* see GCOM_PORT_PAIR.OwnerFile */
    _Out_    PGCOM_PORT_PAIR* OutPortPair
);

VOID GcomPortPairDestroy(
    _In_ PGCOM_DEVICE_CTX DevCtx,
    _In_ PGCOM_PORT_PAIR PortPair
);

/* Deferred destroy — called from EvtFileClose to avoid
 * deleting the device that's currently processing the close. */
VOID GcomScheduleDeferredDestroy(
    _In_ PGCOM_DEVICE_CTX DevCtx,
    _In_ PGCOM_PORT_PAIR PortPair
);

/* Reference counting for safe teardown. */
VOID GcomPortPairAddRef(
    _In_ PGCOM_PORT_PAIR PortPair
);

VOID GcomPortPairRelease(
    _In_ PGCOM_PORT_PAIR PortPair
);

/* Find an unused COM port number. */
ULONG GcomFindFreePortNumber(
    _In_ PGCOM_DEVICE_CTX DevCtx
);

/* Notify companion-side signal waiters of a change. */
VOID GcomSignalChanged(
    _In_ PGCOM_PORT_PAIR PortPair,
    _In_ ULONG ChangedBits
);

/* Complete pending signal waiters; caller holds SignalLock. */
BOOLEAN GcomSignalDeliverLocked(
    _In_ PGCOM_PORT_PAIR PortPair
);

/* Complete pending WaitCommEvent IRPs with Events; caller holds
 * SignalLock. Returns TRUE if there was one. */
BOOLEAN GcomCompleteWaitsLocked(
    _In_ PGCOM_PORT_PAIR PortPair,
    _In_ ULONG Events
);

/* Satisfy pending reads from the ring buffer. */
VOID GcomDrainRingToReads(
    _In_ PGCOM_RING_BUFFER Ring,
    _In_ WDFQUEUE ReadQueue
);

/* Satisfy pending writes into the ring buffer. Returns the bytes added
 * to the ring. PeerReadQueue may be NULL (the COM side is served by
 * GcomComPumpLocked instead). */
ULONG GcomDrainWritesToRing(
    _In_ PGCOM_RING_BUFFER Ring,
    _In_ WDFQUEUE WriteQueue,
    _In_ WDFQUEUE PeerReadQueue
);

/* Record comm events and complete pending WaitCommEvent IRPs. Takes
 * SignalLock; may be called with DataLock held. */
VOID GcomCheckWaitMask(
    _In_ PGCOM_PORT_PAIR PortPair,
    _In_ ULONG Events
);
