/*
 * comport.c — COM port device: serial IOCTL handling + data I/O.
 *
 * This device (\\.\COM<N>) is what external applications open. It
 * implements the full Windows serial port interface (IOCTL_SERIAL_*).
 *
 * Data written here flows into the ComToCompanion ring buffer.
 * Data readable here comes from the CompanionToCom ring buffer.
 * Serial IOCTLs update the port pair's signal state and notify
 * companion-side waiters.
 */

#include "driver.h"
#include <devguid.h>    /* GUID_DEVCLASS_PORTS */

#ifndef MAXDWORD
#define MAXDWORD 0xFFFFFFFF
#endif

/* ── Tracing ──────────────────────────────────────────────────── */

#define TraceEvents(level, flag, msg, ...) \
    KdPrintEx((DPFLTR_DEFAULT_ID, DPFLTR_INFO_LEVEL, "ghostcom [COM]: " msg "\n", ##__VA_ARGS__))


/* ── File create / close callbacks ────────────────────────────── */

VOID
GcomComEvtFileCreate(
    _In_ WDFDEVICE     Device,
    _In_ WDFREQUEST    Request,
    _In_ WDFFILEOBJECT FileObject
)
{
    UNREFERENCED_PARAMETER(Device);

    PGCOM_PORT_DEVICE_CTX devCtx = GcomGetPortDeviceContext(Device);
    PGCOM_PORT_PAIR pp = devCtx->PortPair;

    if (!pp || !pp->Active) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    /* Enforce exclusive access — only one COM-side open at a time. */
    if (InterlockedCompareExchange(&pp->ComSideOpen, 1, 0) != 0) {
        TraceEvents(0, 0, "COM%lu: rejected (already open)", pp->PortNumber);
        WdfRequestComplete(Request, STATUS_SHARING_VIOLATION);
        return;
    }

    /* Take a reference for this file handle. */
    GcomPortPairAddRef(pp);

    /* Set up the file context so I/O handlers can find the port pair. */
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(FileObject);
    fileCtx->FileType = GcomFileTypeCom;
    fileCtx->PortPair = pp;

    /* The wait mask belongs to the handle that set it, as in serial.sys. */
    WdfSpinLockAcquire(pp->SignalLock);
    pp->SignalState.WaitMask = 0;
    pp->EventHistory = 0;
    WdfSpinLockRelease(pp->SignalLock);

    /* Notify the companion side that the COM port was opened. */
    GcomSignalChanged(pp, GCOM_CHANGED_COM_OPEN);

    TraceEvents(0, 0, "COM%lu opened", pp->PortNumber);

    WdfRequestComplete(Request, STATUS_SUCCESS);
}

VOID
GcomComEvtFileClose(
    _In_ WDFFILEOBJECT FileObject
)
{
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(FileObject);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp) {
        return;
    }

    InterlockedExchange(&pp->ComSideOpen, 0);
    TraceEvents(0, 0, "COM%lu closed", pp->PortNumber);

    /*
     * Notify companion watchers that the COM side closed. We still
     * hold our FileCreate reference on pp here (it's released below),
     * so SignalLock and SignalWaitQueue cannot have been torn down by
     * GcomPortPairDestroy yet — destruction only happens when the
     * last reference drops to zero. Signalling before we call Release
     * is safe; signalling *after* would race with companion teardown
     * that decrements the final reference in parallel.
     */
    if (pp->Active) {
        GcomSignalChanged(pp, GCOM_CHANGED_COM_CLOSE);
    }

    /* Drop the reference taken in FileCreate. */
    GcomPortPairRelease(pp);
}

/*
 * IRP_MJ_CLEANUP: the app closed its handle. WDF flushes this file's
 * requests out of our queues, but the current read is driver-owned, so
 * complete it here; otherwise a read with no timeouts would hold the
 * handle open (and ComSideOpen set) until the companion wrote again.
 */
VOID
GcomComEvtFileCleanup(
    _In_ WDFFILEOBJECT FileObject
)
{
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(FileObject);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    /* Destroy completes the current read itself (GcomComShutdownReads). */
    if (!pp || !pp->Active) {
        return;
    }

    WDFREQUEST done = NULL;
    ULONG doneBytes = 0;

    WdfSpinLockAcquire(pp->DataLock);
    WDFREQUEST cur = pp->ComCurrentRead;
    if (cur && !pp->ComCurrentReadCancelling &&
        WdfRequestGetFileObject(cur) == FileObject)
    {
        if (WdfRequestUnmarkCancelable(cur) == STATUS_CANCELLED) {
            pp->ComCurrentReadCancelling = TRUE;  /* cancel callback finishes it */
        } else {
            done = cur;
            doneBytes = pp->ComReadDone;
            pp->ComCurrentRead = NULL;
            pp->ComCurrentReadCancelable = FALSE;
        }
    }
    WdfSpinLockRelease(pp->DataLock);

    if (done) {
        WdfRequestCompleteWithInformation(done, STATUS_CANCELLED, doneBytes);
    }
}


/* ── FlushFileBuffers ─────────────────────────────────────────── */

/*
 * serial.sys queues a flush behind the writes already issued and
 * completes it when its turn comes, so FlushFileBuffers returns once
 * every earlier write has completed. GhostCOM does the same: a flush
 * waits in ComWriteQueue and GcomDrainWritesToRing completes it. It does
 * not wait for the companion to read the ring, just as a write does not.
 *
 * KMDF has no queue callback for IRP_MJ_FLUSH_BUFFERS: unhandled, it
 * fails the IRP with STATUS_INVALID_DEVICE_REQUEST, and
 * WdfDeviceWdmDispatchIrpToIoQueue refuses it too. So the preprocess
 * callback hands the framework the IRP as an internal device control, a
 * request type queues do accept. Cancellation, purge and device removal
 * then treat a waiting flush exactly like a waiting write.
 *
 * User mode cannot send this code: DeviceIoControl issues
 * IRP_MJ_DEVICE_CONTROL, which goes to GcomComEvtIoctl.
 */
#define IOCTL_GCOM_INTERNAL_FLUSH \
    CTL_CODE(FILE_DEVICE_SERIAL_PORT, 0x900, METHOD_NEITHER, FILE_ANY_ACCESS)

static EVT_WDFDEVICE_WDM_IRP_PREPROCESS GcomComPreprocessFlush;

static NTSTATUS
GcomComPreprocessFlush(
    _In_ WDFDEVICE Device,
    _Inout_ PIRP   Irp
)
{
    IoCopyCurrentIrpStackLocationToNext(Irp);

    PIO_STACK_LOCATION next = IoGetNextIrpStackLocation(Irp);
    next->MajorFunction = IRP_MJ_INTERNAL_DEVICE_CONTROL;
    next->MinorFunction = 0;
    RtlZeroMemory(&next->Parameters, sizeof(next->Parameters));
    next->Parameters.DeviceIoControl.IoControlCode = IOCTL_GCOM_INTERNAL_FLUSH;

    return WdfDeviceWdmDispatchPreprocessedIrp(Device, Irp);
}

static EVT_WDF_IO_QUEUE_IO_INTERNAL_DEVICE_CONTROL GcomComEvtInternalIoctl;

static VOID
GcomComEvtInternalIoctl(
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

    if (IoControlCode != IOCTL_GCOM_INTERNAL_FLUSH) {
        WdfRequestComplete(Request, STATUS_INVALID_DEVICE_REQUEST);
        return;
    }

    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(WdfRequestGetFileObject(Request));
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp || !pp->Active) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    WdfSpinLockAcquire(pp->DataLock);
    NTSTATUS st = pp->ComWriteQueue
                      ? WdfRequestForwardToIoQueue(Request, pp->ComWriteQueue)
                      : STATUS_DEVICE_NOT_CONNECTED;
    if (NT_SUCCESS(st)) {
        /* Completes it at once when no write is pended ahead of it. */
        GcomComResumeWritesLocked(pp);
    }
    WdfSpinLockRelease(pp->DataLock);

    if (!NT_SUCCESS(st)) {
        WdfRequestComplete(Request, st);
    }
}


/* ── COM read timer ───────────────────────────────────────────── */

static EVT_WDF_TIMER GcomComReadTimerFunc;


/* ── COM port device creation ─────────────────────────────────── */

NTSTATUS
GcomComPortCreate(
    _In_ WDFDRIVER Driver,
    _In_ PGCOM_DEVICE_CTX DevCtx,
    _In_ PGCOM_PORT_PAIR PortPair,
    _In_ ULONG PortNumber
)
{
    NTSTATUS status;
    PWDFDEVICE_INIT deviceInit;
    WDFDEVICE comDevice;
    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_IO_QUEUE_CONFIG queueConfig;
    WDF_FILEOBJECT_CONFIG fileConfig;

    UNREFERENCED_PARAMETER(DevCtx);

    /* ── Allocate and configure device init ──────────────────── */

    deviceInit = WdfControlDeviceInitAllocate(
        Driver,
        &SDDL_DEVOBJ_SYS_ALL_ADM_RWX_WORLD_RW_RES_R  /* Admins RWX, users RW */
    );
    if (!deviceInit) {
        return STATUS_INSUFFICIENT_RESOURCES;
    }

    /* Assign the device name: \Device\GCOMSerial<N> */
    WCHAR deviceNameBuf[64];
    UNICODE_STRING deviceName;
    RtlStringCbPrintfW(deviceNameBuf, sizeof(deviceNameBuf),
                       L"\\Device\\GCOMSerial%lu", PortNumber);
    RtlInitUnicodeString(&deviceName, deviceNameBuf);

    status = WdfDeviceInitAssignName(deviceInit, &deviceName);
    if (!NT_SUCCESS(status)) {
        WdfDeviceInitFree(deviceInit);
        return status;
    }

    WdfDeviceInitSetIoType(deviceInit, WdfDeviceIoBuffered);
    WdfDeviceInitSetExclusive(deviceInit, FALSE);

    /*
     * A serial port, as serial.sys declares its devices. GetFileType()
     * derives the handle type from this (FileFsDeviceInformation, answered
     * by the I/O manager, not the driver): FILE_DEVICE_SERIAL_PORT gives
     * FILE_TYPE_CHAR, while WDF's default FILE_DEVICE_UNKNOWN gives
     * FILE_TYPE_UNKNOWN. The C runtime's _wopen() rejects an unknown type
     * with EACCES, so Python's open(r"\\.\COM<N>", "r+b") failed here
     * while plain CreateFileW worked (ISSUES.md).
     */
    WdfDeviceInitSetDeviceType(deviceInit, FILE_DEVICE_SERIAL_PORT);

    /* Configure file object support (for tracking open/close). */
    WDF_FILEOBJECT_CONFIG_INIT(&fileConfig,
                               GcomComEvtFileCreate,
                               GcomComEvtFileClose,
                               GcomComEvtFileCleanup);

    WDF_OBJECT_ATTRIBUTES fileAttributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&fileAttributes, GCOM_FILE_CTX);
    WdfDeviceInitSetFileObjectConfig(deviceInit, &fileConfig, &fileAttributes);

    /*
     * Give every request a GCOM_WRITE_CTX so a write that the ring
     * cannot take in one go can be pended and resumed from the right
     * offset instead of completing short. Set on the device, before
     * WdfDeviceCreate, so it applies to all requests the framework
     * delivers to this device's queues.
     */
    WDF_OBJECT_ATTRIBUTES reqAttributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&reqAttributes, GCOM_WRITE_CTX);
    WdfDeviceInitSetRequestAttributes(deviceInit, &reqAttributes);

    status = WdfDeviceInitAssignWdmIrpPreprocessCallback(
        deviceInit, GcomComPreprocessFlush, IRP_MJ_FLUSH_BUFFERS, NULL, 0);
    if (!NT_SUCCESS(status)) {
        WdfDeviceInitFree(deviceInit);
        return status;
    }

    /* ── Create the device ──────────────────────────────────── */

    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, GCOM_PORT_DEVICE_CTX);

    status = WdfDeviceCreate(&deviceInit, &attributes, &comDevice);
    if (!NT_SUCCESS(status)) {
        /* deviceInit is freed on failure */
        return status;
    }

    /* Clear DO_EXCLUSIVE — see companion.c for explanation. */
    {
        PDEVICE_OBJECT wdmDevice = WdfDeviceWdmGetDeviceObject(comDevice);
        if (wdmDevice) {
            wdmDevice->Flags &= ~DO_EXCLUSIVE;
        }
    }

    /* Store port pair reference in the device context. */
    PGCOM_PORT_DEVICE_CTX portDevCtx = GcomGetPortDeviceContext(comDevice);
    portDevCtx->PortPair = PortPair;
    portDevCtx->DevCtx = DevCtx;
    portDevCtx->IsComSide = TRUE;

    PortPair->ComDevice = comDevice;

    /* ── Create the default I/O queue ───────────────────────── */

    WDF_IO_QUEUE_CONFIG_INIT_DEFAULT_QUEUE(&queueConfig,
                                            WdfIoQueueDispatchParallel);
    queueConfig.EvtIoRead = GcomComEvtRead;
    queueConfig.EvtIoWrite = GcomComEvtWrite;
    queueConfig.EvtIoDeviceControl = GcomComEvtIoctl;
    queueConfig.EvtIoInternalDeviceControl = GcomComEvtInternalIoctl;

    WDF_OBJECT_ATTRIBUTES_INIT(&attributes);
    attributes.ParentObject = comDevice;

    WDFQUEUE defaultQueue;
    status = WdfIoQueueCreate(comDevice, &queueConfig, &attributes, &defaultQueue);
    if (!NT_SUCCESS(status)) {
        TraceEvents(0, 0, "COM default queue create failed: 0x%08X", status);
        return status;
    }

    /* ── Create manual queues for pending I/O ───────────────── */

    /* Pending COM reads (waiting for companion to write data). */
    WDF_IO_QUEUE_CONFIG_INIT(&queueConfig, WdfIoQueueDispatchManual);
    WDF_OBJECT_ATTRIBUTES_INIT(&attributes);
    attributes.ParentObject = comDevice;

    status = WdfIoQueueCreate(comDevice, &queueConfig, &attributes,
                               &PortPair->ComReadQueue);
    if (!NT_SUCCESS(status)) {
        TraceEvents(0, 0, "COM read queue create failed: 0x%08X", status);
        return status;
    }

    /* Pending COM writes (when ring buffer is full), and flushes
     * waiting for them. */
    status = WdfIoQueueCreate(comDevice, &queueConfig, &attributes,
                               &PortPair->ComWriteQueue);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    /* Pending WaitCommEvent requests. */
    status = WdfIoQueueCreate(comDevice, &queueConfig, &attributes,
                               &PortPair->WaitMaskQueue);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    /*
     * Read timeout timer — enforces COMMTIMEOUTS total and interval
     * deadlines on the current read. One per port: only the current
     * read has deadlines running, as in serial.sys. Not serialized with
     * the device; it takes DataLock itself.
     */
    {
        WDF_TIMER_CONFIG timerConfig;
        WDF_TIMER_CONFIG_INIT(&timerConfig, GcomComReadTimerFunc);
        timerConfig.AutomaticSerialization = FALSE;

        WDF_OBJECT_ATTRIBUTES timerAttributes;
        WDF_OBJECT_ATTRIBUTES_INIT(&timerAttributes);
        timerAttributes.ParentObject = comDevice;

        status = WdfTimerCreate(&timerConfig, &timerAttributes,
                                &PortPair->ComReadTimer);
        if (!NT_SUCCESS(status)) {
            TraceEvents(0, 0, "COM read timer create failed: 0x%08X", status);
            return status;
        }
    }

    /* ── Create symbolic link: \DosDevices\COM<N> ───────────── */

    WCHAR symLinkBuf[64];
    RtlStringCbPrintfW(symLinkBuf, sizeof(symLinkBuf),
                       L"\\GLOBAL??\\COM%lu", PortNumber);

    PortPair->ComSymLink.Buffer = (PWCHAR)ExAllocatePool2(
        POOL_FLAG_NON_PAGED, sizeof(symLinkBuf), GCOM_POOL_TAG);
    if (!PortPair->ComSymLink.Buffer) {
        return STATUS_INSUFFICIENT_RESOURCES;
    }
    RtlCopyMemory(PortPair->ComSymLink.Buffer, symLinkBuf, sizeof(symLinkBuf));
    PortPair->ComSymLink.Length = (USHORT)(wcslen(symLinkBuf) * sizeof(WCHAR));
    PortPair->ComSymLink.MaximumLength = sizeof(symLinkBuf);

    status = WdfDeviceCreateSymbolicLink(comDevice, &PortPair->ComSymLink);
    if (!NT_SUCCESS(status)) {
        TraceEvents(0, 0, "COM%lu symlink create failed: 0x%08X",
                    PortNumber, status);
        ExFreePoolWithTag(PortPair->ComSymLink.Buffer, GCOM_POOL_TAG);
        PortPair->ComSymLink.Buffer = NULL;
        return status;
    }

    /* ── Register in SERIALCOMM device map ──────────────────── */

    WCHAR valueNameBuf[64];
    WCHAR valueDataBuf[16];
    UNICODE_STRING valueName, valueData;
    UNICODE_STRING registryPath;

    RtlStringCbPrintfW(valueNameBuf, sizeof(valueNameBuf),
                       L"\\Device\\GCOMSerial%lu", PortNumber);
    RtlInitUnicodeString(&valueName, valueNameBuf);

    RtlStringCbPrintfW(valueDataBuf, sizeof(valueDataBuf),
                       L"COM%lu", PortNumber);
    RtlInitUnicodeString(&valueData, valueDataBuf);

    RtlInitUnicodeString(&registryPath,
                         L"\\Registry\\Machine\\HARDWARE\\DEVICEMAP\\SERIALCOMM");

    OBJECT_ATTRIBUTES keyAttr;
    HANDLE keyHandle;
    InitializeObjectAttributes(&keyAttr, &registryPath,
                               OBJ_CASE_INSENSITIVE | OBJ_KERNEL_HANDLE,
                               NULL, NULL);

    status = ZwCreateKey(&keyHandle, KEY_SET_VALUE, &keyAttr, 0, NULL,
                         REG_OPTION_VOLATILE, NULL);
    if (NT_SUCCESS(status)) {
        ZwSetValueKey(keyHandle, &valueName, 0, REG_SZ,
                      valueData.Buffer,
                      valueData.Length + sizeof(WCHAR));
        ZwClose(keyHandle);
    }

    /* ── Finish initialization ──────────────────────────────── */

    WdfControlFinishInitializing(comDevice);

    /* ── Report shadow child to PnP via the child list ────────
     *
     * The child list callback (GcomEvtChildListCreateDevice) creates
     * the actual PDO that appears in the Ports class in Device Manager.
     *
     * IMPORTANT: Do NOT write diagnostic REG_DWORD values into SERIALCOMM.
     * .NET's [System.IO.Ports.SerialPort]::GetPortNames() enumerates that
     * key and casts every value to String — a single REG_DWORD entry
     * makes the whole call throw InvalidCastException, hiding every COM
     * port on the system.
     */
    {
        /* Diagnostic registry helper from driver.c. */
        extern VOID GcomDiagWriteStatus(PCWSTR, ULONG);

        WDFCHILDLIST childList = WdfFdoGetDefaultChildList(DevCtx->FdoDevice);
        GcomDiagWriteStatus(L"AddChild_HasList", childList != NULL ? 1 : 0);

        if (childList) {
            GCOM_CHILD_ID idDesc;
            WDF_CHILD_IDENTIFICATION_DESCRIPTION_HEADER_INIT(&idDesc.Header, sizeof(idDesc));
            idDesc.PortNumber = PortNumber;
            GcomDiagWriteStatus(L"AddChild_DescSize", (ULONG)sizeof(idDesc));
            GcomDiagWriteStatus(L"AddChild_PortNumber", PortNumber);

            /*
             * One-shot add — no BeginScan/EndScan wrapping.
             *
             * BeginScan/EndScan is the pattern for drivers that
             * implement EvtChildListScanForChildren and batch many
             * updates during a periodic rescan. For on-demand adds
             * like ours, the docs (and the MS toaster/bus sample) say
             * to call AddOrUpdateChildDescriptionAsPresent directly.
             *
             * Earlier experiments wrapped this in BeginScan/EndScan on
             * the hypothesis that WDF needed the scan boundary to
             * trigger IoInvalidateDeviceRelations — that turned out to
             * be wrong (children still didn't appear in
             * `CM_Get_Child` after EndScan returned). See ATTEMPTS.md.
             */
            NTSTATUS clSt = WdfChildListAddOrUpdateChildDescriptionAsPresent(
                childList, &idDesc.Header, NULL);
            GcomDiagWriteStatus(L"AddChild_AddStatus", (ULONG)clSt);
            if (!NT_SUCCESS(clSt)) {
                TraceEvents(0, 0, "COM%lu: child list add failed 0x%08X",
                            PortNumber, clSt);
            }

            /*
             * Diagnostic: pull back the PDO that WDF stored in the
             * child list. If this returns a valid handle, WDF knows
             * about the child and will return it in BusRelations —
             * in that case the bug must be further down the stack.
             * If it returns NULL, our add never took effect despite
             * returning success above.
             */
            {
                GCOM_CHILD_ID lookupDesc;
                WDF_CHILD_IDENTIFICATION_DESCRIPTION_HEADER_INIT(
                    &lookupDesc.Header, sizeof(lookupDesc));
                lookupDesc.PortNumber = PortNumber;

                WDF_CHILD_RETRIEVE_INFO retInfo;
                WDF_CHILD_RETRIEVE_INFO_INIT(&retInfo, &lookupDesc.Header);
                WDFDEVICE retrievedPdo =
                    WdfChildListRetrievePdo(childList, &retInfo);
                GcomDiagWriteStatus(L"AddChild_RetrievePdoStatus",
                                    (ULONG)retInfo.Status);
                GcomDiagWriteStatus(L"AddChild_RetrievedPdoLow",
                                    (ULONG)((ULONG_PTR)retrievedPdo & 0xFFFFFFFFUL));
            }

            /*
             * Wait for WDF to invoke EvtChildListCreateDevice and mark
             * the PDO as created. The callback runs asynchronously
             * from AddOrUpdateChildDescriptionAsPresent (we've
             * measured 1 × 100 ms wait being enough). If we don't
             * wait, our IoInvalidateDeviceRelations below runs first,
             * PnP gets an empty BusRelations reply, and nothing later
             * re-kicks PnP (that's exactly the bug trail in ATTEMPTS.md).
             *
             * Note: this polls at PASSIVE_LEVEL via
             * KeDelayExecutionThread, which is safe from the IOCTL
             * dispatch path where GcomPortPairCreate is called.
             */
            PDEVICE_OBJECT physDev =
                WdfDeviceWdmGetPhysicalDevice(DevCtx->FdoDevice);
            GcomDiagWriteStatus(L"AddChild_HasPhysDev",
                                physDev != NULL ? 1 : 0);

            {
                ULONG attempts;
                WDF_CHILD_LIST_RETRIEVE_DEVICE_STATUS lastSt =
                    WdfChildListRetrieveDeviceUndefined;
                WDFDEVICE retrievedPdo = NULL;

                for (attempts = 0; attempts < 10; attempts++) {
                    GCOM_CHILD_ID lookupDesc;
                    WDF_CHILD_IDENTIFICATION_DESCRIPTION_HEADER_INIT(
                        &lookupDesc.Header, sizeof(lookupDesc));
                    lookupDesc.PortNumber = PortNumber;

                    WDF_CHILD_RETRIEVE_INFO retInfo;
                    WDF_CHILD_RETRIEVE_INFO_INIT(&retInfo, &lookupDesc.Header);
                    retrievedPdo = WdfChildListRetrievePdo(childList, &retInfo);
                    lastSt = retInfo.Status;

                    if (lastSt == WdfChildListRetrieveDeviceSuccess) {
                        break;
                    }

                    LARGE_INTEGER delay;
                    delay.QuadPart = -(LONGLONG)100 * 1000 * 10;  /* 100 ms */
                    KeDelayExecutionThread(KernelMode, FALSE, &delay);
                }

                GcomDiagWriteStatus(L"AddChild_WaitAttempts", attempts);
                GcomDiagWriteStatus(L"AddChild_WaitFinalStatus", (ULONG)lastSt);
                GcomDiagWriteStatus(L"AddChild_WaitPdoLow",
                                    (ULONG)((ULONG_PTR)retrievedPdo & 0xFFFFFFFFUL));
            }

            /*
             * Per MSDN IoInvalidateDeviceRelations: for BusRelations,
             * DeviceObject is the PDO of the device whose children
             * changed. For our bus FDO that's the root-enum PDO at the
             * bottom of our stack — returned by
             * WdfDeviceWdmGetPhysicalDevice.
             */
            if (physDev) {
                IoInvalidateDeviceRelations(physDev, BusRelations);
                GcomDiagWriteStatus(L"AddChild_InvalidatedRelations", 1);
            }
        } else {
            TraceEvents(0, 0, "COM%lu: WdfFdoGetDefaultChildList returned NULL",
                        PortNumber);
        }
    }

    TraceEvents(0, 0, "COM port created: COM%lu (\\Device\\GCOMSerial%lu)",
                PortNumber, PortNumber);

    return STATUS_SUCCESS;
}


/* ── COM port destruction ─────────────────────────────────────── */

VOID
GcomComPortDestroy(
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    /* Remove from SERIALCOMM device map. */
    WCHAR valueNameBuf[64];
    UNICODE_STRING valueName, registryPath;

    RtlStringCbPrintfW(valueNameBuf, sizeof(valueNameBuf),
                       L"\\Device\\GCOMSerial%lu", PortPair->PortNumber);
    RtlInitUnicodeString(&valueName, valueNameBuf);

    RtlInitUnicodeString(&registryPath,
                         L"\\Registry\\Machine\\HARDWARE\\DEVICEMAP\\SERIALCOMM");

    OBJECT_ATTRIBUTES keyAttr;
    HANDLE keyHandle;
    InitializeObjectAttributes(&keyAttr, &registryPath,
                               OBJ_CASE_INSENSITIVE | OBJ_KERNEL_HANDLE,
                               NULL, NULL);

    if (NT_SUCCESS(ZwOpenKey(&keyHandle, KEY_SET_VALUE, &keyAttr))) {
        ZwDeleteValueKey(keyHandle, &valueName);
        ZwClose(keyHandle);
    }

    /* Free the symbolic link string buffer. */
    if (PortPair->ComSymLink.Buffer) {
        ExFreePoolWithTag(PortPair->ComSymLink.Buffer, GCOM_POOL_TAG);
        PortPair->ComSymLink.Buffer = NULL;
    }

    /* Delete the COM control device (also removes the symbolic link). */
    if (PortPair->ComDevice) {
        WdfObjectDelete(PortPair->ComDevice);
        PortPair->ComDevice = NULL;
        PortPair->ComReadTimer = NULL;  /* a child of the device */
    }

    /* Remove shadow child from the child list (triggers PDO removal). */
    /* The child list callback created the PDO; reporting it missing
     * tells PnP to remove it. */
}


/* ── COM-side Read ────────────────────────────────────────────── */

/*
 * COM reads follow serial.sys's COMMTIMEOUTS model.
 *
 * Every read is queued FIFO on ComReadQueue. GcomComPumpLocked takes
 * the head as the "current read", decides its mode from the timeouts in
 * force at that moment, and copies ring data into it until it is done:
 *
 *   MAXDWORD / 0 / 0              IMMEDIATE: return what is buffered now,
 *                                 even nothing.
 *   MAXDWORD / MAXDWORD / c       FIRST_BYTE with a deadline: return as
 *     (0 < c < MAXDWORD)          soon as any byte is in, or after c ms
 *                                 with nothing.
 *   0 / 0 / 0                     FIRST_BYTE with no deadline: see below.
 *   anything else                 GENERAL: return when the buffer is
 *                                 full, when the total deadline
 *                                 (multiplier * length + constant ms)
 *                                 passes, or when ReadIntervalTimeout ms
 *                                 pass between bytes once one has come.
 *
 * Deadlines are absolute interrupt times kept on the port pair, and one
 * timer per port is armed for the nearest. A timer that fires late or
 * for an earlier read just re-checks the current read's deadlines and
 * re-arms, so it can never complete the wrong read early.
 *
 * A timed-out read completes with STATUS_TIMEOUT and however many bytes
 * it got, as serial.sys does; STATUS_TIMEOUT is a success status, so
 * ReadFile reports success with a short count.
 *
 * All-zero timeouts deviate from serial.sys on purpose: serial.sys
 * waits for the whole buffer, we complete on the first data. This
 * driver has always behaved that way and callers and tests depend on
 * it (plans/driver-bugs.md, open question 1).
 *
 * Before this, only MAXDWORD/0/0 was honoured: every other read pended
 * until data arrived and then returned whatever was there, so a read
 * with a timeout and no data (pyserial `timeout=1`, .NET ReadTimeout)
 * never returned at all.
 */

#define GCOM_MS_TO_TICKS(ms)  ((ULONGLONG)(ms) * 10000ULL)  /* 100 ns units */

/* Complete the current read. DataLock held. FALSE if a cancel got there
 * first; the cancel callback then completes it. */
static BOOLEAN
GcomComCompleteCurrentLocked(
    _In_ PGCOM_PORT_PAIR pp,
    _In_ NTSTATUS Status
)
{
    WDFREQUEST req = pp->ComCurrentRead;

    if (pp->ComCurrentReadCancelable &&
        WdfRequestUnmarkCancelable(req) == STATUS_CANCELLED)
    {
        pp->ComCurrentReadCancelling = TRUE;
        return FALSE;
    }

    pp->ComCurrentRead = NULL;
    pp->ComCurrentReadCancelable = FALSE;
    WdfRequestCompleteWithInformation(req, Status, pp->ComReadDone);
    return TRUE;
}

static EVT_WDF_REQUEST_CANCEL GcomComEvtReadCancel;

static VOID
GcomComEvtReadCancel(
    _In_ WDFREQUEST Request
)
{
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(WdfRequestGetFileObject(Request));
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;  /* the file's reference keeps it alive */
    ULONG done = 0;

    WdfSpinLockAcquire(pp->DataLock);
    if (pp->ComCurrentRead == Request) {
        done = pp->ComReadDone;
        pp->ComCurrentRead = NULL;
        pp->ComCurrentReadCancelable = FALSE;
        pp->ComCurrentReadCancelling = FALSE;
        GcomComPumpLocked(pp);  /* start the next read */
    }
    WdfSpinLockRelease(pp->DataLock);

    WdfRequestCompleteWithInformation(Request, STATUS_CANCELLED, done);
}

/* Make Request the current read and work out its mode. DataLock held. */
static VOID
GcomComStartReadLocked(
    _In_ PGCOM_PORT_PAIR pp,
    _In_ WDFREQUEST Request,
    _In_ ULONG Length
)
{
    const SERIAL_TIMEOUTS t = pp->Timeouts;
    const ULONGLONG now = KeQueryInterruptTime();

    pp->ComCurrentRead = Request;
    pp->ComCurrentReadCancelable = FALSE;
    pp->ComCurrentReadCancelling = FALSE;
    pp->ComReadLength = Length;
    pp->ComReadDone = 0;
    pp->ComReadTotalDeadline = 0;
    pp->ComReadIntervalTicks = 0;
    pp->ComReadLastByteTime = now;
    pp->ComReadMode = GCOM_READ_MODE_GENERAL;

    if (t.ReadIntervalTimeout == MAXDWORD &&
        t.ReadTotalTimeoutMultiplier == 0 &&
        t.ReadTotalTimeoutConstant == 0)
    {
        pp->ComReadMode = GCOM_READ_MODE_IMMEDIATE;
    }
    else if (t.ReadIntervalTimeout == MAXDWORD &&
             t.ReadTotalTimeoutMultiplier == MAXDWORD &&
             t.ReadTotalTimeoutConstant > 0 &&
             t.ReadTotalTimeoutConstant < MAXDWORD)
    {
        pp->ComReadMode = GCOM_READ_MODE_FIRST_BYTE;
        pp->ComReadTotalDeadline = now + GCOM_MS_TO_TICKS(t.ReadTotalTimeoutConstant);
    }
    else if (t.ReadIntervalTimeout == 0 &&
             t.ReadTotalTimeoutMultiplier == 0 &&
             t.ReadTotalTimeoutConstant == 0)
    {
        pp->ComReadMode = GCOM_READ_MODE_FIRST_BYTE;  /* deliberate; see above */
    }
    else {
        ULONGLONG totalMs = (ULONGLONG)t.ReadTotalTimeoutMultiplier * Length +
                            t.ReadTotalTimeoutConstant;
        if (totalMs > MAXDWORD) {
            totalMs = MAXDWORD;  /* ~49.7 days; keeps the tick math in range */
        }
        if (totalMs != 0) {
            pp->ComReadTotalDeadline = now + GCOM_MS_TO_TICKS(totalMs);
        }
        /* MAXDWORD outside the two special cases means "no interval
         * limit", as it does for serial.sys. */
        if (t.ReadIntervalTimeout != 0 && t.ReadIntervalTimeout != MAXDWORD) {
            pp->ComReadIntervalTicks = GCOM_MS_TO_TICKS(t.ReadIntervalTimeout);
        }
    }
}

/* Arm the timer for the current read's nearest deadline. DataLock held. */
static VOID
GcomComArmReadTimerLocked(
    _In_ PGCOM_PORT_PAIR pp
)
{
    ULONGLONG due = pp->ComReadTotalDeadline;

    if (pp->ComReadIntervalTicks != 0 && pp->ComReadDone > 0) {
        ULONGLONG intervalDue = pp->ComReadLastByteTime + pp->ComReadIntervalTicks;
        if (due == 0 || intervalDue < due) {
            due = intervalDue;
        }
    }

    if (due == 0 || !pp->ComReadTimer) {
        return;  /* nothing to time: waits for data indefinitely */
    }

    ULONGLONG now = KeQueryInterruptTime();
    LONGLONG relative = (due > now) ? (LONGLONG)(due - now) : 1;
    WdfTimerStart(pp->ComReadTimer, -relative);
}

/* Has the current read met its completion condition (other than a
 * timeout)? DataLock held. */
static BOOLEAN
GcomComReadSatisfiedLocked(
    _In_ PGCOM_PORT_PAIR pp
)
{
    if (pp->ComReadDone >= pp->ComReadLength) {
        return TRUE;
    }
    switch (pp->ComReadMode) {
    case GCOM_READ_MODE_IMMEDIATE:  return TRUE;
    case GCOM_READ_MODE_FIRST_BYTE: return pp->ComReadDone > 0;
    default:                        return FALSE;
    }
}

/* Has the current read passed a deadline? DataLock held. */
static BOOLEAN
GcomComReadExpiredLocked(
    _In_ PGCOM_PORT_PAIR pp
)
{
    ULONGLONG now = KeQueryInterruptTime();

    if (pp->ComReadTotalDeadline != 0 && now >= pp->ComReadTotalDeadline) {
        return TRUE;
    }
    if (pp->ComReadIntervalTicks != 0 && pp->ComReadDone > 0 &&
        now >= pp->ComReadLastByteTime + pp->ComReadIntervalTicks)
    {
        return TRUE;
    }
    return FALSE;
}

/*
 * Serve the current read (and the reads queued behind it) from the
 * CompanionToCom ring. Returns the number of bytes taken from the ring.
 * DataLock held.
 */
static ULONG
GcomComServiceReadsLocked(
    _In_ PGCOM_PORT_PAIR pp
)
{
    ULONG consumed = 0;

    for (;;) {
        if (!pp->ComReadQueue) {
            return consumed;  /* destroy in progress */
        }

        if (!pp->ComCurrentRead) {
            WDFREQUEST next;
            if (!NT_SUCCESS(WdfIoQueueRetrieveNextRequest(pp->ComReadQueue, &next))) {
                return consumed;
            }
            PVOID buf;
            size_t bufLen;
            NTSTATUS st = WdfRequestRetrieveOutputBuffer(next, 1, &buf, &bufLen);
            if (!NT_SUCCESS(st)) {
                WdfRequestComplete(next, st);
                continue;
            }
            GcomComStartReadLocked(pp, next, (ULONG)bufLen);
        }

        if (pp->ComCurrentReadCancelling) {
            return consumed;  /* the cancel callback owns it now */
        }

        WDFREQUEST cur = pp->ComCurrentRead;
        if (pp->ComReadDone < pp->ComReadLength) {
            PUCHAR buf;
            NTSTATUS st = WdfRequestRetrieveOutputBuffer(cur, 1, (PVOID*)&buf, NULL);
            if (NT_SUCCESS(st)) {
                ULONG n = GcomRingRead(&pp->CompanionToCom,
                                       buf + pp->ComReadDone,
                                       pp->ComReadLength - pp->ComReadDone);
                if (n > 0) {
                    pp->ComReadDone += n;
                    pp->ComReadLastByteTime = KeQueryInterruptTime();
                    pp->PerfStats.ReceivedCount += n;
                    consumed += n;
                }
            }
        }

        if (GcomComReadSatisfiedLocked(pp)) {
            if (!GcomComCompleteCurrentLocked(pp, STATUS_SUCCESS)) {
                return consumed;
            }
            continue;  /* next read in line */
        }

        if (!pp->ComCurrentReadCancelable) {
            NTSTATUS st = WdfRequestMarkCancelableEx(cur, GcomComEvtReadCancel);
            if (!NT_SUCCESS(st)) {
                /* Already cancelled; our callback will not run for it. */
                pp->ComCurrentRead = NULL;
                WdfRequestCompleteWithInformation(cur, st, pp->ComReadDone);
                continue;
            }
            pp->ComCurrentReadCancelable = TRUE;
        }

        GcomComArmReadTimerLocked(pp);
        return consumed;
    }
}

VOID
GcomComPumpLocked(
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    ULONG added = 0;

    /*
     * Pended writes first, then reads. Reading frees ring space, which
     * may let a pended write resume, which adds data the current read
     * may still want: repeat until the reads take nothing more.
     */
    do {
        if (PortPair->CompWriteQueue) {
            added += GcomDrainWritesToRing(&PortPair->CompanionToCom,
                                           PortPair->CompWriteQueue, NULL);
        }
    } while (GcomComServiceReadsLocked(PortPair) != 0);

    /*
     * Notify WaitCommEvent here rather than in the write path, so data
     * that arrives when a pended write resumes is announced too.
     * SignalLock nests inside DataLock; nothing takes them the other way.
     */
    if (added != 0) {
        GcomCheckWaitMask(PortPair, SERIAL_EV_RXCHAR);
    }
}

static VOID
GcomComReadTimerFunc(
    _In_ WDFTIMER Timer
)
{
    WDFDEVICE comDevice = (WDFDEVICE)WdfTimerGetParentObject(Timer);
    PGCOM_PORT_PAIR pp = GcomGetPortDeviceContext(comDevice)->PortPair;

    WdfSpinLockAcquire(pp->DataLock);
    if (pp->ComCurrentRead && !pp->ComCurrentReadCancelling) {
        if (GcomComReadExpiredLocked(pp)) {
            if (GcomComCompleteCurrentLocked(pp, STATUS_TIMEOUT)) {
                GcomComPumpLocked(pp);  /* start the next read */
            }
        } else {
            GcomComArmReadTimerLocked(pp);  /* early or stale fire */
        }
    }
    WdfSpinLockRelease(pp->DataLock);
}

VOID
GcomComShutdownReads(
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    /* Complete it now, unless a cancel already owns it. */
    WdfSpinLockAcquire(PortPair->DataLock);
    if (PortPair->ComCurrentRead && !PortPair->ComCurrentReadCancelling) {
        (VOID)GcomComCompleteCurrentLocked(PortPair, STATUS_CANCELLED);
    }
    WdfSpinLockRelease(PortPair->DataLock);

    /*
     * A cancel callback that already owns the current read still needs
     * DataLock. Wait until it has cleared ComCurrentRead (it does so
     * under the lock) so DataLock is not deleted under it.
     */
    for (;;) {
        WdfSpinLockAcquire(PortPair->DataLock);
        BOOLEAN busy = PortPair->ComCurrentRead != NULL;
        WdfSpinLockRelease(PortPair->DataLock);
        if (!busy) {
            break;
        }
        LARGE_INTEGER delay;
        delay.QuadPart = -10 * 1000;  /* 1 ms */
        KeDelayExecutionThread(KernelMode, FALSE, &delay);
    }

    /* Wait out a timer callback in flight; none can re-arm, as there is
     * no current read and ComReadQueue is NULL. */
    if (PortPair->ComReadTimer) {
        WdfTimerStop(PortPair->ComReadTimer, TRUE);
    }
}

VOID
GcomComEvtRead(
    _In_ WDFQUEUE   Queue,
    _In_ WDFREQUEST Request,
    _In_ size_t     Length
)
{
    UNREFERENCED_PARAMETER(Queue);
    UNREFERENCED_PARAMETER(Length);

    WDFFILEOBJECT fileObj = WdfRequestGetFileObject(Request);
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(fileObj);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp || !pp->Active) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    /* Queue behind any read already in progress, then let the pump
     * start it if it is first in line. */
    WdfSpinLockAcquire(pp->DataLock);
    NTSTATUS st = pp->ComReadQueue
                      ? WdfRequestForwardToIoQueue(Request, pp->ComReadQueue)
                      : STATUS_DEVICE_NOT_CONNECTED;
    if (NT_SUCCESS(st)) {
        GcomComPumpLocked(pp);
    }
    WdfSpinLockRelease(pp->DataLock);

    if (!NT_SUCCESS(st)) {
        WdfRequestComplete(Request, st);
    }
}


/* ── COM-side Write ───────────────────────────────────────────── */

VOID
GcomComResumeWritesLocked(
    _In_ PGCOM_PORT_PAIR PortPair
)
{
    if (PortPair->ComWriteQueue) {
        PortPair->PerfStats.TransmittedCount +=
            GcomDrainWritesToRing(&PortPair->ComToCompanion,
                                  PortPair->ComWriteQueue,
                                  PortPair->CompReadQueue);
    }
}

VOID
GcomComEvtWrite(
    _In_ WDFQUEUE   Queue,
    _In_ WDFREQUEST Request,
    _In_ size_t     Length
)
{
    UNREFERENCED_PARAMETER(Queue);
    UNREFERENCED_PARAMETER(Length);

    WDFFILEOBJECT fileObj = WdfRequestGetFileObject(Request);
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(fileObj);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp || !pp->Active) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    /*
     * Every write goes through ComWriteQueue, even one the ring could
     * take whole, so writes reach the ring in the order they were issued.
     * Writing straight to the ring let a new write slip in ahead of one
     * still pended.
     *
     * A write is never completed short: serial.sys guarantees the whole
     * buffer is written, and callers that do not loop would lose the
     * tail. GcomDrainWritesToRing copies what fits, records progress on
     * the request, and leaves it pended until the companion reads.
     *
     * WDF recycles request objects without zeroing their context, so
     * BytesWritten is set here, before the request is queued.
     */
    GcomGetWriteContext(Request)->BytesWritten = 0;

    BOOLEAN ringEmpty = FALSE;

    WdfSpinLockAcquire(pp->DataLock);
    NTSTATUS st = pp->ComWriteQueue
                      ? WdfRequestForwardToIoQueue(Request, pp->ComWriteQueue)
                      : STATUS_DEVICE_NOT_CONNECTED;
    if (NT_SUCCESS(st)) {
        GcomComResumeWritesLocked(pp);
        ringEmpty = GcomRingIsEmpty(&pp->ComToCompanion);
    }
    WdfSpinLockRelease(pp->DataLock);

    if (!NT_SUCCESS(st)) {
        WdfRequestComplete(Request, st);
    } else if (ringEmpty) {
        /* Notify WaitCommEvent: everything written has been taken. */
        GcomCheckWaitMask(pp, SERIAL_EV_TXEMPTY);
    }
}


/*
 * Cancel every request in a manual queue (PURGE_TXABORT / RXABORT).
 * DataLock held. Unlike WdfIoQueuePurge this never stops the queue, so
 * a read or write issued right after the purge cannot be refused.
 */
static VOID
GcomAbortQueueLocked(
    _In_opt_ WDFQUEUE Queue
)
{
    WDFREQUEST req;

    while (Queue && NT_SUCCESS(WdfIoQueueRetrieveNextRequest(Queue, &req))) {
        WdfRequestComplete(req, STATUS_CANCELLED);
    }
}


/* ── COM-side IOCTL handler ───────────────────────────────────── */

VOID
GcomComEvtIoctl(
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

    extern VOID GcomDiagWriteStatus(_In_ PCWSTR ValueName,
                                    _In_ ULONG Status);
    GcomDiagWriteStatus(L"ComIoctl_LastCode", IoControlCode);

    WDFFILEOBJECT fileObj = WdfRequestGetFileObject(Request);
    PGCOM_FILE_CTX fileCtx = GcomGetFileContext(fileObj);
    PGCOM_PORT_PAIR pp = fileCtx->PortPair;

    if (!pp || !pp->Active) {
        GcomDiagWriteStatus(L"ComIoctl_NotConnected", IoControlCode);
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_CONNECTED);
        return;
    }

    NTSTATUS status;

    switch (IoControlCode) {

    /* ── Baud Rate ──────────────────────────────────────────── */

    case IOCTL_SERIAL_SET_BAUD_RATE:
    {
        PSERIAL_BAUD_RATE br;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(SERIAL_BAUD_RATE),
                                                (PVOID*)&br, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            pp->SignalState.BaudRate = br->BaudRate;
            WdfSpinLockRelease(pp->SignalLock);
            GcomSignalChanged(pp, GCOM_CHANGED_BAUD);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_GET_BAUD_RATE:
    {
        extern VOID GcomDiagWriteStatus(_In_ PCWSTR ValueName,
                                        _In_ ULONG Status);
        GcomDiagWriteStatus(L"Ioctl_GetBaud_Entered", 1);
        PSERIAL_BAUD_RATE br;
        size_t outLen = 0;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(SERIAL_BAUD_RATE),
                                                 (PVOID*)&br, &outLen);
        GcomDiagWriteStatus(L"Ioctl_GetBaud_RetrieveSt", (ULONG)status);
        GcomDiagWriteStatus(L"Ioctl_GetBaud_OutLen", (ULONG)outLen);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            br->BaudRate = pp->SignalState.BaudRate;
            WdfSpinLockRelease(pp->SignalLock);
            GcomDiagWriteStatus(L"Ioctl_GetBaud_WroteBaud", br->BaudRate);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(SERIAL_BAUD_RATE));
            GcomDiagWriteStatus(L"Ioctl_GetBaud_Completed", 4);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Line Control (data bits, stop bits, parity) ────────── */

    case IOCTL_SERIAL_SET_LINE_CONTROL:
    {
        PSERIAL_LINE_CONTROL lc;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(SERIAL_LINE_CONTROL),
                                                (PVOID*)&lc, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            pp->SignalState.StopBits = lc->StopBits;
            pp->SignalState.Parity = lc->Parity;
            pp->SignalState.DataBits = lc->WordLength;
            WdfSpinLockRelease(pp->SignalLock);
            GcomSignalChanged(pp, GCOM_CHANGED_LINE_CTRL);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_GET_LINE_CONTROL:
    {
        PSERIAL_LINE_CONTROL lc;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(SERIAL_LINE_CONTROL),
                                                 (PVOID*)&lc, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            lc->StopBits = pp->SignalState.StopBits;
            lc->Parity = pp->SignalState.Parity;
            lc->WordLength = pp->SignalState.DataBits;
            WdfSpinLockRelease(pp->SignalLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(SERIAL_LINE_CONTROL));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── DTR / RTS ──────────────────────────────────────────── */

    case IOCTL_SERIAL_SET_DTR:
        WdfSpinLockAcquire(pp->SignalLock);
        pp->SignalState.DtrState = TRUE;
        WdfSpinLockRelease(pp->SignalLock);
        GcomSignalChanged(pp, GCOM_CHANGED_DTR);
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    case IOCTL_SERIAL_CLR_DTR:
        WdfSpinLockAcquire(pp->SignalLock);
        pp->SignalState.DtrState = FALSE;
        WdfSpinLockRelease(pp->SignalLock);
        GcomSignalChanged(pp, GCOM_CHANGED_DTR);
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    case IOCTL_SERIAL_SET_RTS:
        WdfSpinLockAcquire(pp->SignalLock);
        pp->SignalState.RtsState = TRUE;
        WdfSpinLockRelease(pp->SignalLock);
        GcomSignalChanged(pp, GCOM_CHANGED_RTS);
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    case IOCTL_SERIAL_CLR_RTS:
        WdfSpinLockAcquire(pp->SignalLock);
        pp->SignalState.RtsState = FALSE;
        WdfSpinLockRelease(pp->SignalLock);
        GcomSignalChanged(pp, GCOM_CHANGED_RTS);
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    /* ── Break ──────────────────────────────────────────────── */

    case IOCTL_SERIAL_SET_BREAK_ON:
        WdfSpinLockAcquire(pp->SignalLock);
        pp->SignalState.BreakState = TRUE;
        WdfSpinLockRelease(pp->SignalLock);
        GcomSignalChanged(pp, GCOM_CHANGED_BREAK);
        GcomCheckWaitMask(pp, SERIAL_EV_BREAK);
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    case IOCTL_SERIAL_SET_BREAK_OFF:
        WdfSpinLockAcquire(pp->SignalLock);
        pp->SignalState.BreakState = FALSE;
        WdfSpinLockRelease(pp->SignalLock);
        GcomSignalChanged(pp, GCOM_CHANGED_BREAK);
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    /* ── Timeouts ───────────────────────────────────────────── */

    case IOCTL_SERIAL_SET_TIMEOUTS:
    {
        PSERIAL_TIMEOUTS to;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(SERIAL_TIMEOUTS),
                                                (PVOID*)&to, NULL);
        if (NT_SUCCESS(status) &&
            to->ReadIntervalTimeout == MAXDWORD &&
            to->ReadTotalTimeoutMultiplier == MAXDWORD &&
            to->ReadTotalTimeoutConstant == MAXDWORD)
        {
            /* Ambiguous; serial.sys rejects it the same way. */
            status = STATUS_INVALID_PARAMETER;
        }
        if (NT_SUCCESS(status)) {
            /* DataLock, not SignalLock: the read path reads these. A
             * change applies from the next read that starts. */
            WdfSpinLockAcquire(pp->DataLock);
            pp->Timeouts = *to;
            WdfSpinLockRelease(pp->DataLock);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_GET_TIMEOUTS:
    {
        PSERIAL_TIMEOUTS to;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(SERIAL_TIMEOUTS),
                                                 (PVOID*)&to, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->DataLock);
            *to = pp->Timeouts;
            WdfSpinLockRelease(pp->DataLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(SERIAL_TIMEOUTS));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Handshake / Flow Control ───────────────────────────── */

    case IOCTL_SERIAL_SET_HANDFLOW:
    {
        PSERIAL_HANDFLOW hf;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(SERIAL_HANDFLOW),
                                                (PVOID*)&hf, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            pp->SignalState.ControlHandShake = hf->ControlHandShake;
            pp->SignalState.FlowReplace = hf->FlowReplace;
            pp->SignalState.XonLimit = hf->XonLimit;
            pp->SignalState.XoffLimit = hf->XoffLimit;
            WdfSpinLockRelease(pp->SignalLock);
            GcomSignalChanged(pp, GCOM_CHANGED_HANDFLOW);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_GET_HANDFLOW:
    {
        PSERIAL_HANDFLOW hf;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(SERIAL_HANDFLOW),
                                                 (PVOID*)&hf, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            hf->ControlHandShake = pp->SignalState.ControlHandShake;
            hf->FlowReplace = pp->SignalState.FlowReplace;
            hf->XonLimit = pp->SignalState.XonLimit;
            hf->XoffLimit = pp->SignalState.XoffLimit;
            WdfSpinLockRelease(pp->SignalLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(SERIAL_HANDFLOW));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Special Characters ─────────────────────────────────── */

    case IOCTL_SERIAL_SET_CHARS:
    {
        PSERIAL_CHARS ch;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(SERIAL_CHARS),
                                                (PVOID*)&ch, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            pp->SignalState.EofChar = ch->EofChar;
            pp->SignalState.ErrorChar = ch->ErrorChar;
            pp->SignalState.BreakChar = ch->BreakChar;
            pp->SignalState.EventChar = ch->EventChar;
            pp->SignalState.XonChar = ch->XonChar;
            pp->SignalState.XoffChar = ch->XoffChar;
            WdfSpinLockRelease(pp->SignalLock);
            GcomSignalChanged(pp, GCOM_CHANGED_CHARS);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_GET_CHARS:
    {
        PSERIAL_CHARS ch;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(SERIAL_CHARS),
                                                 (PVOID*)&ch, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            ch->EofChar = pp->SignalState.EofChar;
            ch->ErrorChar = pp->SignalState.ErrorChar;
            ch->BreakChar = pp->SignalState.BreakChar;
            ch->EventChar = pp->SignalState.EventChar;
            ch->XonChar = pp->SignalState.XonChar;
            ch->XoffChar = pp->SignalState.XoffChar;
            WdfSpinLockRelease(pp->SignalLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(SERIAL_CHARS));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── WaitCommEvent ──────────────────────────────────────── */

    case IOCTL_SERIAL_SET_WAIT_MASK:
    {
        PULONG mask;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(ULONG),
                                                (PVOID*)&mask, NULL);
        if (NT_SUCCESS(status)) {
            /* As serial.sys: a pending wait completes successfully with
             * no events, and events no longer in the mask are forgotten. */
            WdfSpinLockAcquire(pp->SignalLock);
            (VOID)GcomCompleteWaitsLocked(pp, 0);
            pp->SignalState.WaitMask = *mask;
            pp->EventHistory &= *mask;
            WdfSpinLockRelease(pp->SignalLock);

            GcomSignalChanged(pp, GCOM_CHANGED_WAIT_MASK);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_GET_WAIT_MASK:
    {
        PULONG mask;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(ULONG),
                                                 (PVOID*)&mask, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            *mask = pp->SignalState.WaitMask;
            WdfSpinLockRelease(pp->SignalLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(ULONG));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_WAIT_ON_MASK:
    {
        /*
         * Report events that happened since the last wait at once, else
         * pend until GcomCheckWaitMask records one. The check and the
         * pend share SignalLock with it, so none can slip between them.
         */
        PULONG events;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(ULONG),
                                                 (PVOID*)&events, NULL);
        if (!NT_SUCCESS(status)) {
            WdfRequestComplete(Request, status);
            return;
        }

        WdfSpinLockAcquire(pp->SignalLock);
        if (pp->EventHistory != 0) {
            *events = pp->EventHistory;
            pp->EventHistory = 0;
            WdfSpinLockRelease(pp->SignalLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(ULONG));
            return;
        }
        if (pp->SignalState.WaitMask == 0) {
            status = STATUS_INVALID_PARAMETER;  /* nothing can complete it */
        } else if (!pp->WaitMaskQueue) {
            status = STATUS_DEVICE_NOT_CONNECTED;
        } else {
            status = WdfRequestForwardToIoQueue(Request, pp->WaitMaskQueue);
        }
        WdfSpinLockRelease(pp->SignalLock);

        if (!NT_SUCCESS(status)) {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Modem Status (null-modem crossover) ────────────────── */

    case IOCTL_SERIAL_GET_MODEMSTATUS:
    {
        PULONG modemStatus;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(ULONG),
                                                 (PVOID*)&modemStatus, NULL);
        if (NT_SUCCESS(status)) {
            ULONG ms = 0;
            WdfSpinLockAcquire(pp->SignalLock);
            if (pp->CompDtr) {
                ms |= SERIAL_DSR_STATE | SERIAL_DCD_STATE;
            }
            if (pp->CompRts) {
                ms |= SERIAL_CTS_STATE;
            }
            WdfSpinLockRelease(pp->SignalLock);
            *modemStatus = ms;
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(ULONG));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── COMM Status ────────────────────────────────────────── */

    case IOCTL_SERIAL_GET_COMMSTATUS:
    {
        PSERIAL_STATUS ss;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(SERIAL_STATUS),
                                                 (PVOID*)&ss, NULL);
        if (NT_SUCCESS(status)) {
            RtlZeroMemory(ss, sizeof(SERIAL_STATUS));
            WdfSpinLockAcquire(pp->DataLock);
            ss->AmountInInQueue = GcomRingReadAvailable(&pp->CompanionToCom);
            ss->AmountInOutQueue = GcomRingReadAvailable(&pp->ComToCompanion);
            /*
             * Deliver latched error bits and clear them — matches
             * real hardware semantics (LSR errors cleared by read).
             * We use SERIAL_STATUS.Errors, which ReadFile() surfaces
             * to Win32 apps via ClearCommError(COMSTAT.Errors).
             */
            ss->Errors = pp->PendingErrors;
            pp->PendingErrors = 0;
            /* SERIAL_STATUS.EofReceived / WaitForImmediate left zero. */
            WdfSpinLockRelease(pp->DataLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(SERIAL_STATUS));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Properties ─────────────────────────────────────────── */

    case IOCTL_SERIAL_GET_PROPERTIES:
    {
        PSERIAL_COMMPROP props;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(SERIAL_COMMPROP),
                                                 (PVOID*)&props, NULL);
        if (NT_SUCCESS(status)) {
            RtlZeroMemory(props, sizeof(SERIAL_COMMPROP));
            props->PacketLength = sizeof(SERIAL_COMMPROP);
            props->PacketVersion = 2;
            props->ServiceMask = SERIAL_SP_SERIALCOMM;
            props->MaxTxQueue = GCOM_RING_BUFFER_SIZE;
            props->MaxRxQueue = GCOM_RING_BUFFER_SIZE;
            props->MaxBaud = SERIAL_BAUD_USER;
            props->ProvSubType = SERIAL_SP_RS232;
            props->ProvCapabilities =
                SERIAL_PCF_DTRDSR | SERIAL_PCF_RTSCTS |
                SERIAL_PCF_CD | SERIAL_PCF_PARITY_CHECK |
                SERIAL_PCF_XONXOFF | SERIAL_PCF_SETXCHAR |
                SERIAL_PCF_TOTALTIMEOUTS | SERIAL_PCF_INTTIMEOUTS;
            props->SettableParams =
                SERIAL_SP_PARITY | SERIAL_SP_BAUD |
                SERIAL_SP_DATABITS | SERIAL_SP_STOPBITS |
                SERIAL_SP_HANDSHAKING | SERIAL_SP_PARITY_CHECK |
                SERIAL_SP_CARRIER_DETECT;
            props->SettableBaud =
                SERIAL_BAUD_075 | SERIAL_BAUD_110 | SERIAL_BAUD_150 |
                SERIAL_BAUD_300 | SERIAL_BAUD_600 | SERIAL_BAUD_1200 |
                SERIAL_BAUD_1800 | SERIAL_BAUD_2400 | SERIAL_BAUD_4800 |
                SERIAL_BAUD_7200 | SERIAL_BAUD_9600 | SERIAL_BAUD_14400 |
                SERIAL_BAUD_19200 | SERIAL_BAUD_38400 | SERIAL_BAUD_56K |
                SERIAL_BAUD_57600 | SERIAL_BAUD_115200 | SERIAL_BAUD_128K |
                SERIAL_BAUD_USER;
            props->SettableData =
                SERIAL_DATABITS_5 | SERIAL_DATABITS_6 |
                SERIAL_DATABITS_7 | SERIAL_DATABITS_8;
            props->SettableStopParity =
                SERIAL_STOPBITS_10 | SERIAL_STOPBITS_15 | SERIAL_STOPBITS_20 |
                SERIAL_PARITY_NONE | SERIAL_PARITY_ODD | SERIAL_PARITY_EVEN |
                SERIAL_PARITY_MARK | SERIAL_PARITY_SPACE;
            props->CurrentTxQueue = GCOM_RING_BUFFER_SIZE;
            props->CurrentRxQueue = GCOM_RING_BUFFER_SIZE;

            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(SERIAL_COMMPROP));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Purge ──────────────────────────────────────────────── */

    case IOCTL_SERIAL_PURGE:
    {
        PULONG flags;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(ULONG),
                                                (PVOID*)&flags, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->DataLock);
            if (*flags & SERIAL_PURGE_TXABORT) {
                GcomAbortQueueLocked(pp->ComWriteQueue);
            }
            if (*flags & SERIAL_PURGE_RXABORT) {
                GcomAbortQueueLocked(pp->ComReadQueue);

                /* The read in progress is not in the queue: abort it too. */
                if (pp->ComCurrentRead && !pp->ComCurrentReadCancelling) {
                    (VOID)GcomComCompleteCurrentLocked(pp, STATUS_CANCELLED);
                }
            }

            /*
             * Emptying a ring frees space without a read, so resume the
             * writes pended on it here. Nothing else would: a read of an
             * empty ring just waits.
             */
            if (*flags & SERIAL_PURGE_TXCLEAR) {
                GcomRingFlush(&pp->ComToCompanion);
                GcomComResumeWritesLocked(pp);
            }
            if (*flags & SERIAL_PURGE_RXCLEAR) {
                GcomRingFlush(&pp->CompanionToCom);
                GcomComPumpLocked(pp);
            }
            WdfSpinLockRelease(pp->DataLock);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Queue Size ─────────────────────────────────────────── */

    case IOCTL_SERIAL_SET_QUEUE_SIZE:
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    /* ── DTR/RTS query ──────────────────────────────────────── */

    case IOCTL_SERIAL_GET_DTRRTS:
    {
        PULONG dtrrts;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(ULONG),
                                                 (PVOID*)&dtrrts, NULL);
        if (NT_SUCCESS(status)) {
            ULONG val = 0;
            WdfSpinLockAcquire(pp->SignalLock);
            if (pp->SignalState.DtrState) val |= SERIAL_DTR_STATE;
            if (pp->SignalState.RtsState) val |= SERIAL_RTS_STATE;
            WdfSpinLockRelease(pp->SignalLock);
            *dtrrts = val;
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(ULONG));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Statistics ──────────────────────────────────────────── */

    case IOCTL_SERIAL_GET_STATS:
    {
        PSERIALPERF_STATS stats;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(SERIALPERF_STATS),
                                                 (PVOID*)&stats, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->DataLock);
            *stats = pp->PerfStats;
            WdfSpinLockRelease(pp->DataLock);
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(SERIALPERF_STATS));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_CLEAR_STATS:
        WdfSpinLockAcquire(pp->DataLock);
        RtlZeroMemory(&pp->PerfStats, sizeof(SERIALPERF_STATS));
        WdfSpinLockRelease(pp->DataLock);
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    /* ── No-op IOCTLs (virtual port has no physical hardware) ── */

    case IOCTL_SERIAL_SET_XOFF:
    case IOCTL_SERIAL_SET_XON:
    case IOCTL_SERIAL_RESET_DEVICE:
    case IOCTL_SERIAL_SET_FIFO_CONTROL:
    case IOCTL_SERIAL_LSRMST_INSERT:
    case IOCTL_SERIAL_XOFF_COUNTER:
        WdfRequestComplete(Request, STATUS_SUCCESS);
        return;

    /* ── Immediate Character ────────────────────────────────── */

    case IOCTL_SERIAL_IMMEDIATE_CHAR:
    {
        PUCHAR ch;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(UCHAR),
                                                (PVOID*)&ch, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->DataLock);
            GcomRingWrite(&pp->ComToCompanion, ch, 1);
            if (pp->CompReadQueue) {
                GcomDrainRingToReads(&pp->ComToCompanion, pp->CompReadQueue);
            }
            WdfSpinLockRelease(pp->DataLock);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Config size (for GetCommConfig) ────────────────────── */

    case IOCTL_SERIAL_CONFIG_SIZE:
    {
        PULONG configSize;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(ULONG),
                                                 (PVOID*)&configSize, NULL);
        if (NT_SUCCESS(status)) {
            *configSize = 0;
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(ULONG));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Modem Control Register ─────────────────────────────── */

    case IOCTL_SERIAL_GET_MODEM_CONTROL:
    {
        PULONG mcr;
        status = WdfRequestRetrieveOutputBuffer(Request, sizeof(ULONG),
                                                 (PVOID*)&mcr, NULL);
        if (NT_SUCCESS(status)) {
            ULONG val = 0;
            WdfSpinLockAcquire(pp->SignalLock);
            if (pp->SignalState.DtrState) val |= SERIAL_MCR_DTR;
            if (pp->SignalState.RtsState) val |= SERIAL_MCR_RTS;
            WdfSpinLockRelease(pp->SignalLock);
            *mcr = val;
            WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS,
                                              sizeof(ULONG));
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    case IOCTL_SERIAL_SET_MODEM_CONTROL:
    {
        PULONG mcr;
        status = WdfRequestRetrieveInputBuffer(Request, sizeof(ULONG),
                                                (PVOID*)&mcr, NULL);
        if (NT_SUCCESS(status)) {
            WdfSpinLockAcquire(pp->SignalLock);
            pp->SignalState.DtrState = (*mcr & SERIAL_MCR_DTR) ? TRUE : FALSE;
            pp->SignalState.RtsState = (*mcr & SERIAL_MCR_RTS) ? TRUE : FALSE;
            WdfSpinLockRelease(pp->SignalLock);
            GcomSignalChanged(pp, GCOM_CHANGED_DTR | GCOM_CHANGED_RTS);
            WdfRequestComplete(Request, STATUS_SUCCESS);
        } else {
            WdfRequestComplete(Request, status);
        }
        return;
    }

    /* ── Unknown IOCTL ──────────────────────────────────────── */

    default:
        TraceEvents(0, 0, "Unhandled COM IOCTL: 0x%08X", IoControlCode);
        WdfRequestComplete(Request, STATUS_INVALID_DEVICE_REQUEST);
        return;
    }
}
