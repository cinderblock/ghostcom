/*
 * companion.c — Companion device: user-mode data I/O + signal wait.
 *
 * The companion device (\\.\GCOM<N>) is opened by the
 * GhostCOM native addon. It is the "other end" of the null-modem
 * pair.
 *
 * Data written here flows into CompanionToCom ring buffer → COM reads.
 * Data readable here comes from ComToCompanion ring buffer → COM writes.
 *
 * The companion also supports:
 *   - IOCTL_GCOM_WAIT_SIGNAL_CHANGE — overlapped, inverted-call pattern
 *   - IOCTL_GCOM_GET_SIGNALS       — synchronous snapshot
 *   - IOCTL_GCOM_SET_SIGNALS       — set companion output signals
 */

#include "driver.h"

/* ── Tracing ──────────────────────────────────────────────────── */

#define TraceEvents(level, flag, msg, ...) \
    KdPrintEx((DPFLTR_DEFAULT_ID, DPFLTR_INFO_LEVEL, "ghostcom [COMP]: " msg "\n", ##__VA_ARGS__))


/*
 * Companion device ACL: SYSTEM and Administrators only.
 *
 * Whoever holds the companion handle is the device end of the port: it
 * sees everything the COM side writes and answers as the device. Only an
 * administrator can create a port (control.c), so only an administrator
 * needs to open its companion. Everyone else gets no access; the COM side
 * (\\.\COM<N>, comport.c) stays open to all users, as a serial port is.
 *
 * Was SDDL_DEVOBJ_SYS_ALL_ADM_RWX_WORLD_RW_RES_R, which let any user open
 * a free companion and take over a port an administrator created
 * (ISSUES.md, Security).
 */
static const WCHAR CompanionSddlBuf[] = L"D:P(A;;GA;;;SY)(A;;GA;;;BA)";
static const UNICODE_STRING CompanionSddl = {
    sizeof(CompanionSddlBuf) - sizeof(WCHAR),
    sizeof(CompanionSddlBuf),
    (PWCH)CompanionSddlBuf,
};


/* ── File create / close callbacks ────────────────────────────── */

VOID
GcomCompEvtFileCreate(
    _In_ WDFDEVICE     Device,
    _In_ WDFREQUEST    Request,
    _In_ WDFFILEOBJECT FileObject
)
{
    PGCOM_PORT_DEVICE_CTX devCtx = GcomGetPortDeviceContext(Device);
    PGCOM_PORT_PAIR pp = devCtx->PortPair;

    if (!pp || !pp->Active) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    /* Only allow one companion connection at a time. */
    if (InterlockedCompareExchange(&pp->CompanionSideOpen, 1, 0) != 0) {
        TraceEvents(0, 0, "GCOM%lu: rejected (already open)",
                    pp->CompanionIndex);
        WdfRequestComplete(Request, STATUS_SHARING_VIOLATION);
        return;
    }

    /* Take a reference for this file handle. */
    GcomPortPairAddRef(pp);

    /*
     * Ownership passes from the creating control handle (if any) to
     * this companion handle, whose close already destroys the pair.
     * Races the owner's control-handle cleanup; see driver.h.
     */
    InterlockedExchangePointer(&pp->OwnerFile, NULL);

    /* Set up the file context. */
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(FileObject);
    fileCtx->FileType = GcomFileTypeCompanion;
    fileCtx->PortPair = pp;

    /*
     * A new companion starts with an empty signal latch: it reads the
     * current state with IOCTL_GCOM_GET_SIGNALS, so changes latched
     * before it opened (or left over from a previous companion) would
     * only make its first wait complete with stale news.
     */
    WdfSpinLockAcquire(pp->SignalLock);
    pp->SignalState.ChangedMask = 0;
    WdfSpinLockRelease(pp->SignalLock);

    TraceEvents(0, 0, "GCOM%lu opened", pp->CompanionIndex);

    WdfRequestComplete(Request, STATUS_SUCCESS);
}

VOID
GcomCompEvtFileClose(
    _In_ WDFFILEOBJECT FileObject
)
{
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(FileObject);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp) {
        return;
    }

    /*
     * Only touch pp fields if the port pair is still active.
     * WDF calls EvtFileClose asynchronously — it can fire after
     * GcomPortPairDestroy has already torn down the port pair.
     */
    if (pp->Active) {
        InterlockedExchange(&pp->CompanionSideOpen, 0);
        TraceEvents(0, 0, "GCOM%lu closed — scheduling auto-destroy", pp->CompanionIndex);

        /*
         * Auto-destroy: the companion handle is the ownership token.
         * When it closes (process exit, crash, or explicit close),
         * tear down the entire port pair.
         *
         * IMPORTANT: We cannot call GcomPortPairDestroy inline here
         * because it calls WdfObjectDelete on the companion device,
         * and we're currently inside that device's EvtFileClose
         * callback — that would be a use-after-free / WDF_VIOLATION.
         *
         * Instead, destroy via the control device IOCTL path by
         * marking the port for deferred cleanup. The next operation
         * (or the SelfManagedIoCleanup on driver unload) will
         * clean it up. For immediate cleanup, we use a WDF work item.
         */
        WDFDEVICE compDevice = WdfFileObjectGetDevice(FileObject);
        PGCOM_PORT_DEVICE_CTX portDevCtx = GcomGetPortDeviceContext(compDevice);
        if (portDevCtx->DevCtx) {
            /* Schedule deferred destruction via the control device IOCTL.
             * We reuse destroyPort from user-mode for the actual teardown,
             * but from EvtFileClose we need to do it asynchronously.
             *
             * Simplest safe approach: just mark it inactive and let
             * the next createPort with healZombies clean it up, OR
             * use a system work item for deferred destroy.
             */
            GcomScheduleDeferredDestroy(portDevCtx->DevCtx, pp);
        }
    }

    /* Drop the reference taken in FileCreate. */
    GcomPortPairRelease(pp);
}


/* ── Companion device creation ────────────────────────────────── */

NTSTATUS
GcomCompanionCreate(
    _In_ WDFDRIVER Driver,
    _In_ PGCOM_DEVICE_CTX DevCtx,
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    NTSTATUS status;
    PWDFDEVICE_INIT deviceInit;
    WDFDEVICE compDevice;
    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_IO_QUEUE_CONFIG queueConfig;
    WDF_FILEOBJECT_CONFIG fileConfig;

    UNREFERENCED_PARAMETER(DevCtx);

    /* ── Allocate and configure device init ──────────────────── */

    deviceInit = WdfControlDeviceInitAllocate(
        Driver,
        &CompanionSddl  /* SYSTEM + Admins only */
    );
    if (!deviceInit) {
        return STATUS_INSUFFICIENT_RESOURCES;
    }

    /* Assign the device name: \Device\GCOM<N> */
    WCHAR deviceNameBuf[64];
    UNICODE_STRING deviceName;
    RtlStringCbPrintfW(deviceNameBuf, sizeof(deviceNameBuf),
                       L"\\Device\\GCOM%lu", PortPair->CompanionIndex);
    RtlInitUnicodeString(&deviceName, deviceNameBuf);

    status = WdfDeviceInitAssignName(deviceInit, &deviceName);
    if (!NT_SUCCESS(status)) {
        WdfDeviceInitFree(deviceInit);
        return status;
    }

    WdfDeviceInitSetIoType(deviceInit, WdfDeviceIoBuffered);
    WdfDeviceInitSetExclusive(deviceInit, FALSE);

    /* Configure file object support. */
    WDF_FILEOBJECT_CONFIG_INIT(&fileConfig,
                               GcomCompEvtFileCreate,
                               GcomCompEvtFileClose,
                               WDF_NO_EVENT_CALLBACK);

    WDF_OBJECT_ATTRIBUTES fileAttributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&fileAttributes, GCOM_FILE_CTX);
    WdfDeviceInitSetFileObjectConfig(deviceInit, &fileConfig, &fileAttributes);

    /*
     * Same GCOM_WRITE_CTX as the COM side — the companion's pended
     * writes are resumed by the same GcomDrainWritesToRing, which needs
     * the per-request progress to avoid re-sending bytes the ring
     * already took.
     */
    WDF_OBJECT_ATTRIBUTES reqAttributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&reqAttributes, GCOM_WRITE_CTX);
    WdfDeviceInitSetRequestAttributes(deviceInit, &reqAttributes);

    /* ── Create the device ──────────────────────────────────── */

    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, GCOM_PORT_DEVICE_CTX);

    status = WdfDeviceCreate(&deviceInit, &attributes, &compDevice);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    /*
     * Clear the DO_EXCLUSIVE flag from the underlying WDM device object.
     * WdfDeviceInitSetExclusive(FALSE) doesn't reliably work for control
     * devices — the I/O manager still rejects CreateFile with
     * STATUS_SHARING_VIOLATION. Clearing the flag directly fixes this.
     */
    {
        PDEVICE_OBJECT wdmDevice = WdfDeviceWdmGetDeviceObject(compDevice);
        if (wdmDevice) {
            wdmDevice->Flags &= ~DO_EXCLUSIVE;
            TraceEvents(0, 0, "GCOM%lu: cleared DO_EXCLUSIVE from WDM device",
                        PortPair->CompanionIndex);
        }
    }

    /* Store port pair reference. */
    PGCOM_PORT_DEVICE_CTX portDevCtx = GcomGetPortDeviceContext(compDevice);
    portDevCtx->PortPair = PortPair;
    portDevCtx->DevCtx = DevCtx;
    portDevCtx->IsComSide = FALSE;

    PortPair->CompanionDevice = compDevice;

    /* ── Create the default I/O queue ───────────────────────── */

    WDF_IO_QUEUE_CONFIG_INIT_DEFAULT_QUEUE(&queueConfig,
                                            WdfIoQueueDispatchParallel);
    queueConfig.EvtIoRead = GcomCompEvtRead;
    queueConfig.EvtIoWrite = GcomCompEvtWrite;
    queueConfig.EvtIoDeviceControl = GcomCompEvtIoctl;

    WDF_OBJECT_ATTRIBUTES_INIT(&attributes);
    attributes.ParentObject = compDevice;

    WDFQUEUE defaultQueue;
    status = WdfIoQueueCreate(compDevice, &queueConfig, &attributes, &defaultQueue);
    if (!NT_SUCCESS(status)) {
        TraceEvents(0, 0, "Companion default queue create failed: 0x%08X", status);
        return status;
    }

    /* ── Create manual queues for pending I/O ───────────────── */

    WDF_IO_QUEUE_CONFIG_INIT(&queueConfig, WdfIoQueueDispatchManual);
    WDF_OBJECT_ATTRIBUTES_INIT(&attributes);
    attributes.ParentObject = compDevice;

    /* Pending companion reads. */
    status = WdfIoQueueCreate(compDevice, &queueConfig, &attributes,
                               &PortPair->CompReadQueue);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    /* Pending companion writes. */
    status = WdfIoQueueCreate(compDevice, &queueConfig, &attributes,
                               &PortPair->CompWriteQueue);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    /* Pending signal wait requests (inverted call pattern). */
    status = WdfIoQueueCreate(compDevice, &queueConfig, &attributes,
                               &PortPair->SignalWaitQueue);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    /* ── Create symbolic link: \DosDevices\GCOM<N> ──── */

    WCHAR symLinkBuf[64];
    RtlStringCbPrintfW(symLinkBuf, sizeof(symLinkBuf),
                       L"\\GLOBAL??\\GCOM%lu",
                       PortPair->CompanionIndex);

    PortPair->CompSymLink.Buffer = (PWCHAR)ExAllocatePool2(
        POOL_FLAG_NON_PAGED, sizeof(symLinkBuf), GCOM_POOL_TAG);
    if (!PortPair->CompSymLink.Buffer) {
        return STATUS_INSUFFICIENT_RESOURCES;
    }
    RtlCopyMemory(PortPair->CompSymLink.Buffer, symLinkBuf, sizeof(symLinkBuf));
    PortPair->CompSymLink.Length = (USHORT)(wcslen(symLinkBuf) * sizeof(WCHAR));
    PortPair->CompSymLink.MaximumLength = sizeof(symLinkBuf);

    status = WdfDeviceCreateSymbolicLink(compDevice, &PortPair->CompSymLink);
    if (!NT_SUCCESS(status)) {
        TraceEvents(0, 0, "GCOM%lu symlink create failed: 0x%08X",
                    PortPair->CompanionIndex, status);
        ExFreePoolWithTag(PortPair->CompSymLink.Buffer, GCOM_POOL_TAG);
        PortPair->CompSymLink.Buffer = NULL;
        return status;
    }

    /* ── Finish initialization ──────────────────────────────── */

    WdfControlFinishInitializing(compDevice);

    TraceEvents(0, 0, "Companion device created: GCOM%lu",
                PortPair->CompanionIndex);

    return STATUS_SUCCESS;
}


/* ── Companion device destruction ─────────────────────────────── */

VOID
GcomCompanionDestroy(
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    if (PortPair->CompSymLink.Buffer) {
        ExFreePoolWithTag(PortPair->CompSymLink.Buffer, GCOM_POOL_TAG);
        PortPair->CompSymLink.Buffer = NULL;
    }

    if (PortPair->CompanionDevice) {
        WdfObjectDelete(PortPair->CompanionDevice);
        PortPair->CompanionDevice = NULL;
    }
}


/* ── Companion-side Read ──────────────────────────────────────── */

VOID
GcomCompEvtRead(
    _In_ WDFQUEUE   Queue,
    _In_ WDFREQUEST Request,
    _In_ size_t     Length
)
{
    UNREFERENCED_PARAMETER(Queue);

    WDFFILEOBJECT fileObj = WdfRequestGetFileObject(Request);
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(fileObj);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp || !pp->Active) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    /* Try to read from ComToCompanion ring buffer. */
    PVOID outputBuf;
    size_t outputLen;
    NTSTATUS st = WdfRequestRetrieveOutputBuffer(Request, 1, &outputBuf, &outputLen);
    if (!NT_SUCCESS(st)) {
        WdfRequestComplete(Request, st);
        return;
    }

    WdfSpinLockAcquire(pp->DataLock);

    ULONG bytesRead = GcomRingRead(&pp->ComToCompanion,
                                    (PUCHAR)outputBuf,
                                    (ULONG)min(outputLen, Length));

    if (bytesRead > 0) {
        /* Unblock any pending COM-side writes. */
        if (pp->ComWriteQueue) {
            GcomDrainWritesToRing(&pp->ComToCompanion,
                                  pp->ComWriteQueue,
                                  pp->CompReadQueue);
        }
        WdfSpinLockRelease(pp->DataLock);

        WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS, bytesRead);
    } else {
        /* No data available — pend the request (overlapped ReadFile). */
        st = WdfRequestForwardToIoQueue(Request, pp->CompReadQueue);
        WdfSpinLockRelease(pp->DataLock);

        if (!NT_SUCCESS(st)) {
            WdfRequestComplete(Request, st);
        }
    }
}


/* ── Companion-side Write ─────────────────────────────────────── */

VOID
GcomCompEvtWrite(
    _In_ WDFQUEUE   Queue,
    _In_ WDFREQUEST Request,
    _In_ size_t     Length
)
{
    UNREFERENCED_PARAMETER(Queue);

    WDFFILEOBJECT fileObj = WdfRequestGetFileObject(Request);
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(fileObj);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp || !pp->Active) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    PVOID inputBuf;
    size_t inputLen;
    NTSTATUS st = WdfRequestRetrieveInputBuffer(Request, 1, &inputBuf, &inputLen);
    if (!NT_SUCCESS(st)) {
        WdfRequestComplete(Request, st);
        return;
    }

    WdfSpinLockAcquire(pp->DataLock);

    /*
     * Drop policy — when MaxRxQueued is set, cap the COM-side RX
     * queue at that many bytes.  Any write that would push past
     * the cap is truncated and SERIAL_ERROR_QUEUEOVERRUN is
     * latched so the COM-side app sees the overflow on its next
     * ClearCommError / IOCTL_SERIAL_GET_COMMSTATUS.
     *
     * When the policy drops, we still complete with the *full*
     * requested length so the companion-side writer doesn't see
     * backpressure — matching the lossy hardware-style behavior we're
     * emulating. That is ONLY correct when `dropped` is set; without a
     * drop policy a partial write is pended, never reported as whole.
     */
    ULONG requested = (ULONG)min(inputLen, Length);

    /*
     * As on the COM side: EvtIoWrite only sees NEW requests, so this
     * path always starts at offset 0 and BytesWritten is assigned, never
     * read, here. Resumes go through GcomDrainWritesToRing. WDF recycles
     * request objects without guaranteeing a zeroed context, so reading
     * a stale value would skip the head of the caller's buffer.
     */
    PGCOM_WRITE_CTX wctx = GcomGetWriteContext(Request);

    ULONG toWrite = requested;
    BOOLEAN dropped = FALSE;

    if (pp->MaxRxQueued > 0) {
        ULONG currentlyQueued = GcomRingReadAvailable(&pp->CompanionToCom);
        ULONG allowed = (currentlyQueued >= pp->MaxRxQueued)
                            ? 0
                            : pp->MaxRxQueued - currentlyQueued;
        if (toWrite > allowed) {
            toWrite = allowed;
            dropped = TRUE;
            pp->PendingErrors |= SERIAL_ERROR_QUEUEOVERRUN;
        }
    }

    ULONG bytesWritten = 0;
    if (toWrite > 0) {
        bytesWritten = GcomRingWrite(&pp->CompanionToCom,
                                      (const PUCHAR)inputBuf,
                                      toWrite);
    }
    wctx->BytesWritten = bytesWritten;

    /*
     * Whatever landed must become visible to the COM side immediately —
     * whether or not this request is finished. Doing this before the
     * pend below is what keeps a partially-written request from
     * deadlocking: the reader drains the ring, which frees space, which
     * resumes us via GcomDrainWritesToRing.
     */
    if (bytesWritten > 0) {
        KdPrintEx((DPFLTR_DEFAULT_ID, DPFLTR_ERROR_LEVEL,
            "ghostcom [COMP WRITE]: wrote %lu bytes to ring, draining to COM reads\n",
            bytesWritten));
        GcomComPumpLocked(pp);
    }

    /*
     * Finished when the whole buffer is in, or when the drop policy
     * deliberately discarded the surplus.
     *
     * This used to complete with `requested` whenever ANY bytes made it
     * into the ring, so a partially-accepted write reported full success
     * and the surplus was thrown away. Under sustained load that silently
     * lost a handful of bytes per megabyte — nondeterministically, since
     * it only bit when the ring happened to be nearly full. That is what
     * made throughput.test.ts stall a few bytes short of its target.
     */
    if (!dropped && bytesWritten < requested) {
        st = WdfRequestForwardToIoQueue(Request, pp->CompWriteQueue);

        if (NT_SUCCESS(st)) {
            /*
             * Same deadlock as the COM side: GcomDrainRingToReads above
             * may have just emptied the ring into a pending COM read, and
             * the only other resume trigger (GcomComEvtRead) fires solely
             * when a read finds data — impossible while the ring is empty
             * waiting on this request. Resume now if space is free.
             */
            GcomDrainWritesToRing(&pp->CompanionToCom,
                                  pp->CompWriteQueue,
                                  NULL);
            GcomComPumpLocked(pp);
        }

        WdfSpinLockRelease(pp->DataLock);

        if (!NT_SUCCESS(st)) {
            WdfRequestComplete(Request, st);
        } else if (bytesWritten > 0) {
            GcomCheckWaitMask(pp, SERIAL_EV_RXCHAR);
        }
        return;
    }

    WdfSpinLockRelease(pp->DataLock);

    /*
     * Report the full requested length: either every byte is in the
     * ring, or the drop policy discarded the surplus on purpose and the
     * reader will see SERIAL_ERROR_QUEUEOVERRUN on its next
     * ClearCommError.
     */
    WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS, requested);

    /* Notify WaitCommEvent on the COM side. */
    ULONG events = 0;
    if (bytesWritten > 0) events |= SERIAL_EV_RXCHAR;
    if (dropped)          events |= SERIAL_EV_ERR;
    if (events) {
        GcomCheckWaitMask(pp, events);
    }
}


/* ── Companion-side IOCTL handler ─────────────────────────────── */

VOID
GcomCompEvtIoctl(
    _In_ WDFQUEUE   Queue,
    _In_ WDFREQUEST Request,
    _In_ size_t     OutputBufferLength,
    _In_ size_t     InputBufferLength,
    _In_ ULONG      IoControlCode
)
{
    UNREFERENCED_PARAMETER(Queue);
    UNREFERENCED_PARAMETER(OutputBufferLength);
    UNREFERENCED_PARAMETER(InputBufferLength);

    WDFFILEOBJECT fileObj = WdfRequestGetFileObject(Request);
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(fileObj);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp || !pp->Active) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    NTSTATUS status;

    switch (IoControlCode) {

    /* ── Wait for signal change (overlapped / inverted call) ── */

    case IOCTL_GCOM_WAIT_SIGNAL_CHANGE:
    {
        /*
         * Pend this request in the signal wait queue. It will be
         * completed by GcomSignalChanged() when the COM side
         * changes any configuration.
         *
         * The user-mode addon issues this overlapped and blocks
         * its signal-watcher thread on the overlapped event. When
         * the driver completes this request, the thread wakes up,
         * reads the signal state, and re-issues the IOCTL.
         *
         * Changes latched while no wait was pending (ChangedMask != 0)
         * complete this request at once. The check and the pend happen
         * under SignalLock, the same lock GcomSignalChanged latches and
         * delivers under, so no change can slip between them.
         */
        PGCOM_SIGNAL_STATE output;
        status = WdfRequestRetrieveOutputBuffer(
            Request, sizeof(GCOM_SIGNAL_STATE), (PVOID*)&output, NULL);
        if (!NT_SUCCESS(status)) {
            WdfRequestComplete(Request, status);
            return;
        }

        WdfSpinLockAcquire(pp->SignalLock);
        if (pp->SignalState.ChangedMask != 0) {
            *output = pp->SignalState;
            pp->SignalState.ChangedMask = 0;
            WdfSpinLockRelease(pp->SignalLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(GCOM_SIGNAL_STATE));
            return;
        }
        status = pp->SignalWaitQueue
                     ? WdfRequestForwardToIoQueue(Request, pp->SignalWaitQueue)
                     : STATUS_DEVICE_NOT_CONNECTED;
        WdfSpinLockRelease(pp->SignalLock);

        if (!NT_SUCCESS(status)) {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Get current signal state ─────────────────────────── */

    case IOCTL_GCOM_GET_SIGNALS:
    {
        PGCOM_SIGNAL_STATE output;
        status = WdfRequestRetrieveOutputBuffer(
            Request, sizeof(GCOM_SIGNAL_STATE),
            (PVOID*)&output, NULL
        );
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            *output = pp->SignalState;
            /*
             * From the companion's perspective, DtrState/RtsState are
             * its OWN output lines — those are stored in pp->CompDtr
             * and pp->CompRts. The SignalState.DtrState / .RtsState
             * fields represent the COM side's DTR/RTS (set by the
             * app that opened \\.\COMn). A companion userspace call
             * to getSignals() expects to read back what it last
             * asserted via setSignals(), not what the COM side is
             * signaling. Overwrite with CompDtr/CompRts so the round
             * trip works symmetrically on both ends of the pair.
             */
            output->DtrState = pp->CompDtr ? 1 : 0;
            output->RtsState = pp->CompRts ? 1 : 0;
            WdfSpinLockRelease(pp->SignalLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(GCOM_SIGNAL_STATE));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Set companion output signals ─────────────────────── */

    case IOCTL_GCOM_SET_SIGNALS:
    {
        PGCOM_SET_SIGNALS input;
        status = WdfRequestRetrieveInputBuffer(
            Request, sizeof(GCOM_SET_SIGNALS),
            (PVOID*)&input, NULL
        );
        if (NT_SUCCESS(status)) {
            BOOLEAN newDtr = input->DtrState ? TRUE : FALSE;
            BOOLEAN newRts = input->RtsState ? TRUE : FALSE;

            WdfSpinLockAcquire(pp->SignalLock);
            BOOLEAN oldDtr = pp->CompDtr;
            BOOLEAN oldRts = pp->CompRts;

            pp->CompDtr = newDtr;
            pp->CompRts = newRts;
            WdfSpinLockRelease(pp->SignalLock);

            /*
             * If companion signals changed, notify the COM side's
             * WaitCommEvent. Through null-modem crossover:
             *   Companion DTR → COM sees DSR + DCD
             *   Companion RTS → COM sees CTS
             *
             * Compare using local variables captured under the lock,
             * not by re-reading pp->CompDtr/CompRts which could race.
             */
            ULONG events = 0;
            if (newRts != oldRts) events |= SERIAL_EV_CTS;
            if (newDtr != oldDtr) events |= SERIAL_EV_DSR | SERIAL_EV_RLSD;
            if (events) {
                GcomCheckWaitMask(pp, events);
            }

            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Inject RX errors (for testing) ─────────────────────── */

    case IOCTL_GCOM_INJECT_RX_ERRORS:
    {
        PGCOM_INJECT_ERRORS input;
        status = WdfRequestRetrieveInputBuffer(
            Request, sizeof(GCOM_INJECT_ERRORS),
            (PVOID*)&input, NULL
        );
        if (NT_SUCCESS(status)) {
            ULONG errorMask = input->ErrorMask;
            ULONG fireEventMask = input->FireEventMask;

            /*
             * Latch the error bits.  Real hardware OR-s new LSR error
             * bits into the existing latched state until a read clears
             * them — we mirror that.
             */
            WdfSpinLockAcquire(pp->DataLock);
            pp->PendingErrors |= errorMask;
            WdfSpinLockRelease(pp->DataLock);

            /*
             * Optionally fire WaitCommEvent.  Caller decides which
             * events apply (typically EV_ERR always; EV_BREAK iff
             * SERIAL_ERROR_BREAK was injected); we just mask against
             * the COM side's current wait mask.
             */
            if (fireEventMask) {
                GcomCheckWaitMask(pp, fireEventMask);
            }

            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Set RX drop policy (for testing overrun) ──────────── */

    case IOCTL_GCOM_SET_DROP_POLICY:
    {
        PGCOM_SET_DROP_POLICY input;
        status = WdfRequestRetrieveInputBuffer(
            Request, sizeof(GCOM_SET_DROP_POLICY),
            (PVOID*)&input, NULL
        );
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->DataLock);
            pp->MaxRxQueued = input->MaxRxQueued;
            WdfSpinLockRelease(pp->DataLock);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    default:
        TraceEvents(0, 0, "Unhandled companion IOCTL: 0x%08X", IoControlCode);
        WdfRequestComplete(Request, STATUS_INVALID_DEVICE_REQUEST);
        return;
    }
}
