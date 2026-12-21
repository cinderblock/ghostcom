#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Create the Root\GhostCOM device node and install the driver onto it.

.DESCRIPTION
    Replacement for `devcon install ghostcom.inf Root\GhostCOM` when devcon
    is not available. Invokes the same SetupAPI + newdev.dll sequence that
    devcon uses internally: SetupDiCreateDeviceInfo -> SetupDiSetDeviceRegistryProperty
    (hardware ID) -> SetupDiCallClassInstaller(DIF_REGISTERDEVICE) ->
    UpdateDriverForPlugAndPlayDevices.

    Needed because pnputil /add-driver /install only stages packages and
    binds them to EXISTING devices - it does not create ROOT-enumerated
    devnodes from scratch.

    Refuses to run if a Root\GhostCOM node already exists in any state: a
    second one can never start. If installing the driver fails, the node it
    just created is removed again, so a retry starts clean.
#>

param(
    [string]$InfPath = (Join-Path $PSScriptRoot "..\driver\windows\build\x64\Release\ghostcom.inf"),
    [string]$HardwareId = "Root\GhostCOM"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $InfPath)) {
    Write-Error "INF not found at: $InfPath"
    exit 1
}

$InfPath = (Resolve-Path $InfPath).Path

. (Join-Path $PSScriptRoot "root-device.ps1")
$existing = @(Get-GhostComRootDevice)
if ($existing.Count -gt 0) {
    Write-Error "Root\GhostCOM already exists ($($existing -join ', ')). Update it with install-driver.ps1, or remove it with uninstall-driver.ps1."
    exit 1
}

Write-Host "Creating root device Root\GhostCOM and installing $InfPath" -ForegroundColor Cyan

$source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DevInstaller {
    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid ClassGuid, IntPtr hwndParent);

    [DllImport("setupapi.dll", SetLastError = true)]
    public static extern bool SetupDiDestroyDeviceInfoList(IntPtr DeviceInfoSet);

    [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool SetupDiCreateDeviceInfoW(
        IntPtr DeviceInfoSet,
        [MarshalAs(UnmanagedType.LPWStr)] string DeviceName,
        ref Guid ClassGuid,
        [MarshalAs(UnmanagedType.LPWStr)] string DeviceDescription,
        IntPtr hwndParent,
        int CreationFlags,
        ref SP_DEVINFO_DATA DeviceInfoData);

    [DllImport("setupapi.dll", SetLastError = true)]
    public static extern bool SetupDiSetDeviceRegistryPropertyW(
        IntPtr DeviceInfoSet,
        ref SP_DEVINFO_DATA DeviceInfoData,
        int Property,
        byte[] PropertyBuffer,
        int PropertyBufferSize);

    [DllImport("setupapi.dll", SetLastError = true)]
    public static extern bool SetupDiCallClassInstaller(
        int InstallFunction,
        IntPtr DeviceInfoSet,
        ref SP_DEVINFO_DATA DeviceInfoData);

    [DllImport("newdev.dll", SetLastError = true, CharSet = CharSet.Unicode, EntryPoint = "UpdateDriverForPlugAndPlayDevicesW")]
    public static extern bool UpdateDriverForPlugAndPlayDevices(
        IntPtr hwndParent,
        [MarshalAs(UnmanagedType.LPWStr)] string HardwareId,
        [MarshalAs(UnmanagedType.LPWStr)] string FullInfPath,
        int InstallFlags,
        out bool bRebootRequired);

    [StructLayout(LayoutKind.Sequential)]
    public struct SP_DEVINFO_DATA {
        public int cbSize;
        public Guid ClassGuid;
        public int DevInst;
        public IntPtr Reserved;
    }

    public const int SPDRP_HARDWAREID = 0x01;
    public const int DICD_GENERATE_ID = 0x01;
    public const int DIF_REMOVE = 0x05;
    public const int DIF_REGISTERDEVICE = 0x19;
    public const int INSTALLFLAG_FORCE = 0x01;

    public static int Install(string infPath, string hardwareId, Guid classGuid, string className) {
        IntPtr devInfoSet = SetupDiCreateDeviceInfoList(ref classGuid, IntPtr.Zero);
        if (devInfoSet == IntPtr.Zero || devInfoSet == new IntPtr(-1))
            return Marshal.GetLastWin32Error();

        try {
            SP_DEVINFO_DATA devInfoData = new SP_DEVINFO_DATA();
            devInfoData.cbSize = Marshal.SizeOf(devInfoData);

            if (!SetupDiCreateDeviceInfoW(devInfoSet, className, ref classGuid, null, IntPtr.Zero, DICD_GENERATE_ID, ref devInfoData))
                return Marshal.GetLastWin32Error();

            // MULTI_SZ hardware ID: the string followed by double null
            byte[] hwIdBytes = Encoding.Unicode.GetBytes(hardwareId + "\0\0");
            if (!SetupDiSetDeviceRegistryPropertyW(devInfoSet, ref devInfoData, SPDRP_HARDWAREID, hwIdBytes, hwIdBytes.Length))
                return Marshal.GetLastWin32Error();

            if (!SetupDiCallClassInstaller(DIF_REGISTERDEVICE, devInfoSet, ref devInfoData))
                return Marshal.GetLastWin32Error();

            bool rebootRequired;
            if (!UpdateDriverForPlugAndPlayDevices(IntPtr.Zero, hardwareId, infPath, INSTALLFLAG_FORCE, out rebootRequired)) {
                int error = Marshal.GetLastWin32Error();
                // Don't leave a driverless node for the next install to trip over.
                if (!SetupDiCallClassInstaller(DIF_REMOVE, devInfoSet, ref devInfoData))
                    Console.Error.WriteLine("Could not remove the new device node: Win32 error " + Marshal.GetLastWin32Error());
                return error;
            }

            return 0;
        } finally {
            SetupDiDestroyDeviceInfoList(devInfoSet);
        }
    }
}
'@

Add-Type -TypeDefinition $source -Language CSharp -ErrorAction Stop

# System class GUID (matches INF: Class = System)
$systemClassGuid = [Guid]"4D36E97D-E325-11CE-BFC1-08002BE10318"

$rc = [DevInstaller]::Install($InfPath, $HardwareId, $systemClassGuid, "System")

if ($rc -eq 0) {
    Write-Host "Device created and driver installed." -ForegroundColor Green
    exit 0
} else {
    Write-Host ("Install failed with Win32 error: {0} (0x{0:X8})" -f $rc) -ForegroundColor Red
    exit $rc
}
