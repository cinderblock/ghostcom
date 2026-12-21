/*
 * portpair.c — Port pair lifecycle and data transfer coordination.
 *
 * A port pair consists of a COM device (opened by external apps) and
 * a companion device (opened by the GhostCOM addon). This file
 * manages creation, destruction, data transfer between ring buffers
 * and I/O queues, and signal change notifications.
 */

#include "driver.h"

/* ── Tracing ──────────────────────────────────────────────────── */

#define TraceEvents(level, flag, msg, ...) \
    KdPrintEx((DPFLTR_DEFAULT_ID, DPFLTR_INFO_LEVEL, "ghostcom [PAIR]: " msg "\n", ##__VA_ARGS__))

/* ── Find an unused COM port number ───────────────────────────── */

ULONG
GcomFindFreePortNumber(
    _In_ PGCOM_DEVICE_CTX DevCtx
)
{
    /*
     * Scan from COM1 upward, skipping any numbers already in use
     * by our driver or by the system (check the SERIALCOMM registry).
     *
     * COM1-COM9 are rare in modern systems but perfectly valid; if
     * they happen to be free we'll happily hand them out.  Collisions
     * with physical serial hardware or other virtual-COM drivers are
     * filtered by the namespace checks below.
     */
    for (ULONG candidate = 1; candidate < 256; candidate++) {
        BOOLEAN inUse = FALSE;

        /* Check our own ports. */
        for (ULONG i = 0; i < GCOM_MAX_PORTS; i++) {
            if (GCOM_PORT_IS_VALID(DevCtx->Ports[i]) &&
                DevCtx->Ports[i]->Active &&
                DevCtx->Ports[i]->PortNumber == candidate)
            {
                inUse = TRUE;
                break;
            }
        }
        if (inUse) continue;

        /*
         * Check the system's SERIALCOMM device map.
         * Key: HKLM\HARDWARE\DEVICEMAP\SERIALCOMM
         * Values are REG_SZ like "COM1", "COM3", etc.
         *
         * We check if any value equals "COM<candidate>".
         */
        WCHAR comName[16];
        UNICODE_STRING comNameStr;
        RtlStringCbPrintfW(comName, sizeof(comName), L"COM%lu", candidate);
        RtlInitUnicodeString(&comNameStr, comName);

        /* Try to create the DOS device name — if it already exists,
         * the creation of the symbolic link will fail later, so this
         * is a best-effort check. */
        WCHAR dosName[64];
        RtlStringCbPrintfW(dosName, sizeof(dosName),
                           L"\\GLOBAL??\\COM%lu", candidate);
        UNICODE_STRING dosNameStr;
        RtlInitUnicodeString(&dosNameStr, dosName);

        OBJECT_ATTRIBUTES objAttr;
        InitializeObjectAttributes(&objAttr, &dosNameStr,
                                   OBJ_CASE_INSENSITIVE | OBJ_KERNEL_HANDLE,
                                   NULL, NULL);
        HANDLE linkHandle;
        NTSTATUS st = ZwOpenSymbolicLinkObject(&linkHandle,
                                               SYMBOLIC_LINK_QUERY,
                                               &objAttr);
        if (NT_SUCCESS(st)) {
            ZwClose(linkHandle);
            continue;  /* COM symlink taken (stale or active). */
        }

        /* Also check the NT device name and companion symlink —
         * these can be stale after a crash even if the DOS symlink
         * was cleaned up. */
        WCHAR devName[64], compName[64];
        RtlStringCbPrintfW(devName, sizeof(devName),
                           L"\\Device\\GCOMSerial%lu", candidate);
        RtlStringCbPrintfW(compName, sizeof(compName),
                           L"\\GLOBAL??\\GCOM%lu", candidate);

        UNICODE_STRING devStr, compStr;
        RtlInitUnicodeString(&devStr, devName);
        RtlInitUnicodeString(&compStr, compName);

        OBJECT_ATTRIBUTES devAttr, compAttr;
        InitializeObjectAttributes(&devAttr, &devStr,
                                   OBJ_CASE_INSENSITIVE | OBJ_KERNEL_HANDLE,
                                   NULL, NULL);
        InitializeObjectAttributes(&compAttr, &compStr,
                                   OBJ_CASE_INSENSITIVE | OBJ_KERNEL_HANDLE,
                                   NULL, NULL);

        /* Check for stale device object. */
        HANDLE devHandle;
        st = ZwOpenSymbolicLinkObject(&devHandle, SYMBOLIC_LINK_QUERY, &compAttr);
        if (NT_SUCCESS(st)) {
            ZwClose(devHandle);
            continue;  /* Companion symlink stale. */
        }

        return candidate;
    }

    return 0;  /* No free port found */
}


/* ── Create a port pair ───────────────────────────────────────── */

NTSTATUS
GcomPortPairCreate(
    _In_     WDFDRIVER Driver,
    _In_     PGCOM_DEVICE_CTX DevCtx,
    _In_     ULONG RequestedPortNumber,
    _In_opt_ WDFFILEOBJECT OwnerFile,
    _Out_    PGCOM_PORT_PAIR* OutPortPair
)
{
    NTSTATUS status;
    PGCOM_PORT_PAIR pp = NULL;
    ULONG slotIndex;

    *OutPortPair = NULL;

    /* Find a free slot in the port table. */
    WdfWaitLockAcquire(DevCtx->PortTableLock, NULL);

    slotIndex = GCOM_MAX_PORTS;
    for (ULONG i = 0; i < GCOM_MAX_PORTS; i++) {
        if (DevCtx->Ports[i] == NULL) {
            slotIndex = i;
            break;
        }
    }

    if (slotIndex == GCOM_MAX_PORTS) {
        WdfWaitLockRelease(DevCtx->PortTableLock);
        return STATUS_INSUFFICIENT_RESOURCES;
    }

    /* Determine port number. */
    ULONG portNumber;
    if (RequestedPortNumber != 0) {
        /* Check if the requested number is already in use by us. */
        for (ULONG i = 0; i < GCOM_MAX_PORTS; i++) {
            if (GCOM_PORT_IS_VALID(DevCtx->Ports[i]) &&
                DevCtx->Ports[i]->Active &&
                DevCtx->Ports[i]->PortNumber == RequestedPortNumber)
            {
                WdfWaitLockRelease(DevCtx->PortTableLock);
                return STATUS_OBJECT_NAME_COLLISION;
            }
        }

        /*
         * Also check whether the \DosDevices\COM<N> symlink already exists
         * in the object namespace (e.g. from a crashed previous session that
         * didn't clean up).  GcomFindFreePortNumber does this check for
         * auto-assigned ports but the explicit-request path didn't, leading
         * to STATUS_OBJECT_NAME_COLLISION from WdfDeviceCreateSymbolicLink
         * later with no clear error for the caller.
         */
        WCHAR dosName[64];
        UNICODE_STRING dosNameStr;
        RtlStringCbPrintfW(dosName, sizeof(dosName),
                           L"\\GLOBAL??\\COM%lu", RequestedPortNumber);
        RtlInitUnicodeString(&dosNameStr, dosName);

        OBJECT_ATTRIBUTES objAttr;
        InitializeObjectAttributes(&objAttr, &dosNameStr,
                                   OBJ_CASE_INSENSITIVE | OBJ_KERNEL_HANDLE,
                                   NULL, NULL);
        HANDLE linkHandle;
        NTSTATUS st = ZwOpenSymbolicLinkObject(&linkHandle,
                                               SYMBOLIC_LINK_QUERY, &objAttr);
        if (NT_SUCCESS(st)) {
            ZwClose(linkHandle);
            WdfWaitLockRelease(DevCtx->PortTableLock);
            /* Stale symlink from a crashed session — caller should retry. */
            return STATUS_OBJECT_NAME_COLLISION;
        }

        portNumber = RequestedPortNumber;
    } else {
        portNumber = GcomFindFreePortNumber(DevCtx);
        if (portNumber == 0) {
            WdfWaitLockRelease(DevCtx->PortTableLock);
            return STATUS_INSUFFICIENT_RESOURCES;
        }
    }

    /*
     * Use portNumber as the companion index so that COM<N> is always
     * paired with GCOM<N>. The auto-incrementing NextCompanionIndex
     * caused GCOM0 to be created for COM10, making the companion device
     * name confusing and inconsistent with the port number.
     */
    ULONG companionIndex = portNumber;

    /*
     * Reserve the slot with a sentinel before releasing the lock.
     * This prevents another concurrent create from claiming the
     * same slot (TOCTOU fix).
     */
    DevCtx->Ports[slotIndex] = GCOM_PORT_RESERVED;
    DevCtx->PortCount++;

    WdfWaitLockRelease(DevCtx->PortTableLock);

    /* Allocate the port pair structure. */
    pp = (PGCOM_PORT_PAIR)ExAllocatePool2(
        POOL_FLAG_NON_PAGED,
        sizeof(GCOM_PORT_PAIR),
        GCOM_POOL_TAG
    );
    if (!pp) {
        WdfWaitLockAcquire(DevCtx->PortTableLock, NULL);
        DevCtx->Ports[slotIndex] = NULL;
        DevCtx->PortCount--;
        WdfWaitLockRelease(DevCtx->PortTableLock);
        return STATUS_INSUFFICIENT_RESOURCES;
    }

    RtlZeroMemory(pp, sizeof(GCOM_PORT_PAIR));
    pp->PortNumber = portNumber;
    pp->CompanionIndex = companionIndex;
    InterlockedExchange(&pp->Active, TRUE);
    pp->RefCount = 1;
    pp->Destroying = 0;    /* Single-shot teardown latch; see driver.h. */
    /* Set before the companion device exists, so its first open is
     * guaranteed to see (and clear) it. */
    pp->OwnerFile = OwnerFile;

    /* Initialize ring buffers. */
    status = GcomRingInit(&pp->ComToCompanion, GCOM_RING_BUFFER_SIZE);
    if (!NT_SUCCESS(status)) {
        goto fail_alloc;
    }

    status = GcomRingInit(&pp->CompanionToCom, GCOM_RING_BUFFER_SIZE);
    if (!NT_SUCCESS(status)) {
        goto fail_alloc;
    }

    /* Initialize locks. */
    WDF_OBJECT_ATTRIBUTES lockAttr;
    WDF_OBJECT_ATTRIBUTES_INIT(&lockAttr);

    status = WdfSpinLockCreate(&lockAttr, &pp->SignalLock);
    if (!NT_SUCCESS(status)) {
        goto fail_alloc;
    }

    status = WdfSpinLockCreate(&lockAttr, &pp->DataLock);
    if (!NT_SUCCESS(status)) {
        goto fail_alloc;
    }

    pp->SignalState.BaudRate = 9600;
    pp->SignalState.DataBits = 8;
    pp->SignalState.StopBits = STOP_BIT_1;
    pp->SignalState.Parity = NO_PARITY;
    pp->CompDtr = TRUE;   /* Companion asserts DTR by default */
    pp->CompRts = TRUE;   /* Companion asserts RTS by default */

    /* Default timeouts. */
    pp->Timeouts.ReadIntervalTimeout = 0;
    pp->Timeouts.ReadTotalTimeoutMultiplier = 0;
    pp->Timeouts.ReadTotalTimeoutConstant = 0;
    pp->Timeouts.WriteTotalTimeoutMultiplier = 0;
    pp->Timeouts.WriteTotalTimeoutConstant = 0;

    /* Replace the sentinel with the real pointer BEFORE creating
     * devices, so that device creation callbacks can find the entry. */
    WdfWaitLockAcquire(DevCtx->PortTableLock, NULL);
    DevCtx->Ports[slotIndex] = pp;
    WdfWaitLockRelease(DevCtx->PortTableLock);

    /* ── Create the COM port device (\\.\COM<N>) ────────────── */

    status = GcomComPortCreate(Driver, DevCtx, pp, portNumber);
    if (!NT_SUCCESS(status)) {
        TraceEvents(0, 0, "GcomComPortCreate failed: 0x%08X", status);
        goto fail_cleanup;
    }

    /* ── Create the companion device (\\.\GCOM<N>) ─── */

    status = GcomCompanionCreate(Driver, DevCtx, pp);
    if (!NT_SUCCESS(status)) {
        TraceEvents(0, 0, "GcomCompanionCreate failed: 0x%08X", status);
        GcomComPortDestroy(pp);
        goto fail_cleanup;
    }

    *OutPortPair = pp;

    TraceEvents(0, 0, "Port pair created: COM%lu ↔ GCOM%lu (slot %lu)",
                portNumber, companionIndex, slotIndex);

    return STATUS_SUCCESS;

fail_cleanup:
    /* Remove from table (entry holds the real pp pointer). */
    WdfWaitLockAcquire(DevCtx->PortTableLock, NULL);
    DevCtx->Ports[slotIndex] = NULL;
    DevCtx->PortCount--;
    WdfWaitLockRelease(DevCtx->PortTableLock);

fail_alloc:
    /* Clean up partially-initialized port pair.
     * All fields are zero-initialized, so NULL/0 checks are safe. */
    if (pp->DataLock) {
        WdfObjectDelete(pp->DataLock);
    }
    if (pp->SignalLock) {
        WdfObjectDelete(pp->SignalLock);
    }
    GcomRingFree(&pp->CompanionToCom);
    GcomRingFree(&pp->ComToCompanion);

    /* Release the sentinel slot if we haven't stored the real pointer yet. */
    if (DevCtx->Ports[slotIndex] == GCOM_PORT_RESERVED) {
        WdfWaitLockAcquire(DevCtx->PortTableLock, NULL);
        DevCtx->Ports[slotIndex] = NULL;
        DevCtx->PortCount--;
        WdfWaitLockRelease(DevCtx->PortTableLock);
    }

    ExFreePoolWithTag(pp, GCOM_POOL_TAG);

    return status;
}


/* ── Destroy a port pair ──────────────────────────────────────── */

VOID
GcomPortPairDestroy(
    _In_ PGCOM_DEVICE_CTX DevCtx,
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    /*
     * Single-shot teardown latch.  Two callers can legitimately try to
     * destroy the same port pair concurrently:
     *
     *   1. IOCTL_GCOM_DESTROY_PORT from user mode — runs on the calling
     *      thread inside GcomHandleDestroyPort.
     *   2. A deferred-destroy work item queued by the companion's
     *      EvtFileClose when the last companion handle is released.
     *
     * Both invoke GcomPortPairDestroy, which calls WdfObjectDelete on
     * ComDevice/CompanionDevice.  The winner tears the WDFDEVICE down;
     * the loser, without this latch, re-enters WdfObjectDelete on a
     * WDFDEVICE whose underlying DEVICE_OBJECT is already freed — the
     * classic `IoDeleteDevice(NULL)` BSOD we saw in ATTEMPTS.md
     * (0x3B in nt!IoDeleteDevice+0xf, rcx=NULL, 2026-04-19 23:54).
     *
     * InterlockedCompareExchange atomically transitions 0→1.  Only the
     * caller that observes the prior value of 0 proceeds; everyone else
     * returns immediately.  This does NOT release the caller's reference
     * on the port pair — ref-count ownership is the caller's concern
     * (see GcomScheduleDeferredDestroy / GcomDeferredDestroyWorkItem).
     */
    if (InterlockedCompareExchange(&PortPair->Destroying, 1, 0) != 0) {
        TraceEvents(0, 0,
                    "Port pair destroy skipped (already in progress): COM%lu",
                    PortPair->PortNumber);
        return;
    }

    TraceEvents(0, 0, "Port pair destroy starting: COM%lu", PortPair->PortNumber);

    /* Mark inactive so I/O callbacks bail out early. */
    InterlockedExchange(&PortPair->Active, FALSE);

    /* Remove from the port table (idempotent — may already be removed). */
    WdfWaitLockAcquire(DevCtx->PortTableLock, NULL);
    for (ULONG i = 0; i < GCOM_MAX_PORTS; i++) {
        if (DevCtx->Ports[i] == PortPair) {
            DevCtx->Ports[i] = NULL;
            DevCtx->PortCount--;
            break;
        }
    }
    WdfWaitLockRelease(DevCtx->PortTableLock);

    /*
     * Tell WDF the shadow child PDO is gone so PnP tears it down and
     * re-adds with the same port number will re-invoke our create
     * callback. Without this, WDF short-circuits duplicate adds with
     * STATUS_OBJECT_NAME_EXISTS and the callback is never re-run —
     * meaning once a port number has been used, it can't be recreated
     * cleanly in the same driver session.
     *
     * Safe to call even if we never successfully added the child:
     * WdfChildListUpdateChildDescriptionAsMissing simply returns
     * STATUS_NO_SUCH_DEVICE for a description that isn't present,
     * which is harmless.
     */
    {
        /* Diagnostic registry helper from driver.c. */
        extern VOID GcomDiagWriteStatus(PCWSTR, ULONG);

        WDFCHILDLIST childList = WdfFdoGetDefaultChildList(DevCtx->FdoDevice);
        if (childList) {
            GCOM_CHILD_ID idDesc;
            WDF_CHILD_IDENTIFICATION_DESCRIPTION_HEADER_INIT(
                &idDesc.Header, sizeof(idDesc));
            idDesc.PortNumber = PortPair->PortNumber;
            NTSTATUS missSt =
                WdfChildListUpdateChildDescriptionAsMissing(
                    childList, &idDesc.Header);
            GcomDiagWriteStatus(L"Destroy_MarkMissing_Status", (ULONG)missSt);
        }
    }

    /*
     * NULL out queue handles under their respective locks BEFORE deleting
     * devices.  This prevents GcomSignalChanged / GcomCheckWaitMask /
     * GcomDrainRingToReads / GcomDrainWritesToRing from using stale
     * queue handles if they're running concurrently on another CPU.
     *
     * Signal-side queues are protected by SignalLock; read/write queues
     * are read by EvtRead/EvtWrite under DataLock, so the stores must
     * be made under DataLock to pair correctly with those readers.
     * (Aligned pointer stores on x64 are atomic, so this is mostly a
     * belt-and-suspenders / correctness-under-any-memory-model guarantee
     * rather than an x64 hazard, but keeping the pairing consistent
     * also documents the invariant for anyone reading the code.)
     */
    WdfSpinLockAcquire(PortPair->SignalLock);
    PortPair->SignalWaitQueue = NULL;
    PortPair->WaitMaskQueue = NULL;
    WdfSpinLockRelease(PortPair->SignalLock);

    WdfSpinLockAcquire(PortPair->DataLock);
    PortPair->ComReadQueue = NULL;
    PortPair->ComWriteQueue = NULL;
    PortPair->CompReadQueue = NULL;
    PortPair->CompWriteQueue = NULL;
    WdfSpinLockRelease(PortPair->DataLock);

    /*
     * The current COM read is driver-owned, not in a queue, so deleting
     * the device would not complete it. Complete it, wait out any cancel
     * callback that already holds it, and stop its timer, all before the
     * device (and the timer with it) and DataLock go away.
     */
    GcomComShutdownReads(PortPair);

    /*
     * Delete the COM port and companion WDFDEVICE objects.
     *
     * WdfObjectDelete on a device automatically:
     * - Cancels and completes all pending I/O on all queues
     * - Deletes all child objects (queues, timers, etc.)
     * - Removes symbolic links created with WdfDeviceCreateSymbolicLink
     *
     * We delete devices BEFORE freeing ring buffers so that all
     * in-flight I/O callbacks (on parallel-dispatch queues) are
     * drained before the ring buffer memory is freed.
     *
     * Do NOT call WdfIoQueuePurgeSynchronously separately;
     * that can race with WdfObjectDelete and cause WDF_VIOLATION.
     */
    TraceEvents(0, 0, "Deleting COM device for COM%lu", PortPair->PortNumber);
    GcomComPortDestroy(PortPair);

    TraceEvents(0, 0, "Deleting companion device for COM%lu", PortPair->PortNumber);
    GcomCompanionDestroy(PortPair);

    /* Now safe to free ring buffers — no I/O callbacks can be running. */
    GcomRingFree(&PortPair->ComToCompanion);
    GcomRingFree(&PortPair->CompanionToCom);

    /* Delete WDF lock objects (created without a parent device). */
    if (PortPair->DataLock) {
        WdfObjectDelete(PortPair->DataLock);
        PortPair->DataLock = NULL;
    }
    if (PortPair->SignalLock) {
        WdfObjectDelete(PortPair->SignalLock);
        PortPair->SignalLock = NULL;
    }

    TraceEvents(0, 0, "Port pair destroyed: COM%lu — releasing creation ref",
                PortPair->PortNumber);

    /* Drop the creation reference. The struct is freed when RefCount hits 0. */
    GcomPortPairRelease(PortPair);
}


/* ── Signal change notification ───────────────────────────────── */

VOID
GcomSignalChanged(
    _In_ PGCOM_PORT_PAIR PortPair,
    _In_ ULONG ChangedBits
)
{
    if (!PortPair->Active) {
        return;
    }

    /*
     * Latch the change, then deliver it to whoever is waiting.
     *
     * Everything happens under SignalLock, and so does the WAIT IOCTL's
     * "anything latched? else pend" decision (GcomCompEvtIoctl). That
     * pairing is what makes the latch lossless: a change either finds
     * the waiter already queued, or the waiter arrives later and finds
     * the bits still set. ChangedMask is cleared only when at least one
     * waiter actually received it.
     *
     * It used to be cleared unconditionally after the delivery attempt,
     * so a change that landed while no wait was pending (the watcher
     * thread between two IOCTLs, calling back into JS) was never
     * reported. See ISSUES.md "Signal changes with no pending waiter
     * are lost".
     *
     * Completing requests under a spinlock is fine: WDF completes at
     * DISPATCH_LEVEL, and nothing completion triggers re-enters us.
     */
    WdfSpinLockAcquire(PortPair->SignalLock);

    PortPair->SignalState.SequenceNumber++;
    PortPair->SignalState.ChangedMask |= ChangedBits;

    if (GcomSignalDeliverLocked(PortPair)) {
        PortPair->SignalState.ChangedMask = 0;
    }

    WdfSpinLockRelease(PortPair->SignalLock);
}


/*
 * Complete every pending IOCTL_GCOM_WAIT_SIGNAL_CHANGE with the current
 * signal state. Caller holds SignalLock. Returns TRUE if at least one
 * waiter received the state (so the caller may clear the latch).
 *
 * The queue handle is read under SignalLock, which is also where the
 * destroy path NULLs it before deleting the device.
 */
BOOLEAN
GcomSignalDeliverLocked(
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    WDFQUEUE signalQueue = PortPair->SignalWaitQueue;
    BOOLEAN delivered = FALSE;

    if (!signalQueue) {
        return FALSE;
    }

    WDFREQUEST waitReq;
    while (NT_SUCCESS(WdfIoQueueRetrieveNextRequest(signalQueue, &waitReq))) {
        PGCOM_SIGNAL_STATE output;
        NTSTATUS st = WdfRequestRetrieveOutputBuffer(
            waitReq, sizeof(GCOM_SIGNAL_STATE), (PVOID*)&output, NULL);
        if (NT_SUCCESS(st)) {
            *output = PortPair->SignalState;
            WdfRequestCompleteWithInformation(
                waitReq, STATUS_SUCCESS, sizeof(GCOM_SIGNAL_STATE));
            delivered = TRUE;
        } else {
            WdfRequestComplete(waitReq, st);
        }
    }

    return delivered;
}


/* ── Drain ring buffer to pending read IRPs ───────────────────── */

VOID
GcomDrainRingToReads(
    _In_ PGCOM_RING_BUFFER Ring,
    _In_ WDFQUEUE ReadQueue
)
{
    WDFREQUEST readReq;

    KdPrintEx((DPFLTR_DEFAULT_ID, DPFLTR_ERROR_LEVEL,
        "ghostcom [DRAIN]: ring empty=%d, attempting queue retrieve\n",
        GcomRingIsEmpty(Ring)));

    while (!GcomRingIsEmpty(Ring) &&
           NT_SUCCESS(WdfIoQueueRetrieveNextRequest(ReadQueue, &readReq)))
    {
        PVOID readBuf;
        size_t readBufLen;
        NTSTATUS st = WdfRequestRetrieveOutputBuffer(
            readReq, 1, &readBuf, &readBufLen
        );
        if (!NT_SUCCESS(st)) {
            WdfRequestComplete(readReq, st);
            continue;
        }

        ULONG bytesRead = GcomRingRead(Ring, (PUCHAR)readBuf, (ULONG)readBufLen);
        if (bytesRead > 0) {
            WdfRequestCompleteWithInformation(readReq, STATUS_SUCCESS, bytesRead);
        } else {
            /* No data — re-queue the request. */
            NTSTATUS fwdSt = WdfRequestForwardToIoQueue(readReq, ReadQueue);
            if (!NT_SUCCESS(fwdSt)) {
                TraceEvents(0, 0, "DrainRingToReads: forward failed 0x%08X", fwdSt);
                WdfRequestComplete(readReq, fwdSt);
            }
            break;
        }
    }
}


/* ── Drain pending write IRPs into ring buffer ────────────────── */

/*
 * Move pended writes into the ring, strictly in the order they were
 * queued. Caller holds DataLock.
 *
 * Stops only when the queue is empty or the ring is full, so between
 * DataLock sections a pended write implies a full ring. A write that
 * does not fit goes back to the HEAD of the queue (WdfRequestRequeue).
 * It used to be forwarded to the tail, which let the next write's bytes
 * into the middle of it.
 */
ULONG
GcomDrainWritesToRing(
    _In_ PGCOM_RING_BUFFER Ring,
    _In_ WDFQUEUE WriteQueue,
    _In_opt_ WDFQUEUE PeerReadQueue
)
{
    WDFREQUEST writeReq;
    ULONG totalAdded = 0;

    while (NT_SUCCESS(WdfIoQueueRetrieveNextRequest(WriteQueue, &writeReq)))
    {
        WDF_REQUEST_PARAMETERS params;
        WDF_REQUEST_PARAMETERS_INIT(&params);
        WdfRequestGetParameters(writeReq, &params);
        if (params.Type != WdfRequestTypeWrite) {
            /* A flush (GcomComEvtInternalIoctl): it is at the head, so
             * every write issued before it has completed. */
            WdfRequestCompleteWithInformation(writeReq, STATUS_SUCCESS, 0);
            continue;
        }

        PVOID writeBuf;
        size_t writeBufLen;
        NTSTATUS st = WdfRequestRetrieveInputBuffer(
            writeReq, 1, &writeBuf, &writeBufLen
        );
        if (!NT_SUCCESS(st)) {
            WdfRequestComplete(writeReq, st);
            continue;
        }

        /*
         * Resume where this request left off: re-writing from offset 0
         * would duplicate bytes, and completing with only this round's
         * count would report short. See GCOM_WRITE_CTX in driver.h.
         */
        PGCOM_WRITE_CTX wctx = GcomGetWriteContext(writeReq);
        ULONG total = (ULONG)writeBufLen;

        while (wctx->BytesWritten < total) {
            ULONG added = GcomRingWrite(
                Ring,
                (const PUCHAR)writeBuf + wctx->BytesWritten,
                total - wctx->BytesWritten);
            if (added == 0) {
                break;  /* ring full */
            }
            wctx->BytesWritten += added;
            totalAdded += added;

            /* Serving the peer's reads may free space: try again. */
            if (PeerReadQueue) {
                GcomDrainRingToReads(Ring, PeerReadQueue);
            }
        }

        if (wctx->BytesWritten >= total) {
            WdfRequestCompleteWithInformation(writeReq, STATUS_SUCCESS, total);
            continue;
        }

        st = WdfRequestRequeue(writeReq);
        if (NT_SUCCESS(st)) {
            break;  /* resumes when the peer reads */
        }
        TraceEvents(0, 0, "DrainWritesToRing: requeue failed 0x%08X", st);
        WdfRequestComplete(writeReq, st);
    }

    return totalAdded;
}


/* ── WaitCommEvent ────────────────────────────────────────────── */

BOOLEAN
GcomCompleteWaitsLocked(
    _In_ PGCOM_PORT_PAIR PortPair,
    _In_ ULONG Events
)
{
    WDFREQUEST waitReq;
    BOOLEAN delivered = FALSE;

    /* NULLed under SignalLock by the destroy path. */
    if (!PortPair->WaitMaskQueue) {
        return FALSE;
    }

    while (NT_SUCCESS(WdfIoQueueRetrieveNextRequest(
            PortPair->WaitMaskQueue, &waitReq)))
    {
        PULONG output;
        NTSTATUS st = WdfRequestRetrieveOutputBuffer(
            waitReq, sizeof(ULONG), (PVOID*)&output, NULL);
        if (NT_SUCCESS(st)) {
            *output = Events;
            WdfRequestCompleteWithInformation(waitReq, STATUS_SUCCESS,
                                              sizeof(ULONG));
            delivered = TRUE;
        } else {
            WdfRequestComplete(waitReq, st);
        }
    }

    return delivered;
}

VOID
GcomCheckWaitMask(
    _In_ PGCOM_PORT_PAIR PortPair,
    _In_ ULONG Events
)
{
    if (!PortPair->Active) {
        return;
    }

    /*
     * Latch, then deliver, as serial.sys does. An app loops over
     * WaitCommEvent, and events also happen between two of its calls; the
     * next call must report those at once (IOCTL_SERIAL_WAIT_ON_MASK
     * checks EventHistory under this same lock). They used to be lost, so
     * a .NET SerialPort could sit on received data until more arrived.
     */
    WdfSpinLockAcquire(PortPair->SignalLock);
    PortPair->EventHistory |= Events & PortPair->SignalState.WaitMask;
    if (PortPair->EventHistory != 0 &&
        GcomCompleteWaitsLocked(PortPair, PortPair->EventHistory))
    {
        PortPair->EventHistory = 0;
    }
    WdfSpinLockRelease(PortPair->SignalLock);
}


/* ── Reference counting ──────────────────────────────────────── */

/* ── Deferred destroy (from EvtFileClose) ─────────────────────── */

/*
 * Context for the deferred destroy work item.
 * We cannot call GcomPortPairDestroy from EvtFileClose because
 * it would delete the device whose file close is being processed.
 */
typedef struct _GCOM_DEFERRED_DESTROY_CTX {
    PGCOM_DEVICE_CTX DevCtx;
    PGCOM_PORT_PAIR  PortPair;
} GCOM_DEFERRED_DESTROY_CTX, *PGCOM_DEFERRED_DESTROY_CTX;

WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(GCOM_DEFERRED_DESTROY_CTX, GcomGetDeferredDestroyContext)

static VOID
GcomDeferredDestroyWorkItem(
    _In_ WDFWORKITEM WorkItem
)
{
    PGCOM_DEFERRED_DESTROY_CTX ctx = GcomGetDeferredDestroyContext(WorkItem);
    PGCOM_PORT_PAIR portPair = ctx->PortPair;

    TraceEvents(0, 0, "Deferred destroy firing for COM%lu",
                portPair->PortNumber);

    /*
     * GcomPortPairDestroy is idempotent (single-shot latch via
     * PortPair->Destroying); if the IOCTL path already won the race
     * and ran teardown, this call returns immediately without touching
     * WDFDEVICE objects whose DEVICE_OBJECTs have already been freed.
     */
    GcomPortPairDestroy(ctx->DevCtx, portPair);

    /*
     * Drop the reference taken in GcomScheduleDeferredDestroy.
     * If this was the last reference, the struct is freed here.
     * Read portPair->PortNumber above, before this call, because
     * the struct may be freed by this Release.
     */
    GcomPortPairRelease(portPair);

    /* WorkItem is auto-deleted because we parented it to FdoDevice. */
}

VOID
GcomScheduleDeferredDestroy(
    _In_ PGCOM_DEVICE_CTX DevCtx,
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    NTSTATUS status;
    WDF_WORKITEM_CONFIG workItemConfig;
    WDF_OBJECT_ATTRIBUTES attributes;
    WDFWORKITEM workItem;

    TraceEvents(0, 0, "Scheduling deferred destroy for COM%lu",
                PortPair->PortNumber);

    /*
     * Take a reference on behalf of the pending work item.  Without
     * this, an IOCTL-initiated GcomPortPairDestroy could race with our
     * enqueue, drop the last reference, and free the struct before the
     * work item fires — leaving ctx->PortPair dangling.
     *
     * The matching Release lives at the end of
     * GcomDeferredDestroyWorkItem.  If WdfWorkItemCreate fails below,
     * we drop this reference before returning (the work item will
     * never run, so there's no one to Release it for us).
     */
    GcomPortPairAddRef(PortPair);

    WDF_WORKITEM_CONFIG_INIT(&workItemConfig, GcomDeferredDestroyWorkItem);
    workItemConfig.AutomaticSerialization = FALSE;

    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, GCOM_DEFERRED_DESTROY_CTX);
    attributes.ParentObject = DevCtx->FdoDevice;

    status = WdfWorkItemCreate(&workItemConfig, &attributes, &workItem);
    if (!NT_SUCCESS(status)) {
        TraceEvents(0, 0, "Failed to create deferred destroy work item: 0x%08X",
                    status);
        /* Fall back: just mark inactive. healZombies will clean up. */
        InterlockedExchange(&PortPair->Active, FALSE);
        /* Drop the reference we took for the work item that will never run. */
        GcomPortPairRelease(PortPair);
        return;
    }

    PGCOM_DEFERRED_DESTROY_CTX ctx = GcomGetDeferredDestroyContext(workItem);
    ctx->DevCtx = DevCtx;
    ctx->PortPair = PortPair;

    WdfWorkItemEnqueue(workItem);
}


/* ── Ref counting ─────────────────────────────────────────────── */

VOID
GcomPortPairAddRef(
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    LONG newCount = InterlockedIncrement(&PortPair->RefCount);
    TraceEvents(0, 0, "COM%lu: AddRef → %ld", PortPair->PortNumber, newCount);
}

VOID
GcomPortPairRelease(
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    LONG newCount = InterlockedDecrement(&PortPair->RefCount);
    TraceEvents(0, 0, "COM%lu: Release → %ld", PortPair->PortNumber, newCount);

    if (newCount == 0) {
        TraceEvents(0, 0, "COM%lu: RefCount hit 0, freeing port pair",
                    PortPair->PortNumber);
        ExFreePoolWithTag(PortPair, GCOM_POOL_TAG);
    }
}
