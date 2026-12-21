#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Install the GhostCOM virtual COM port kernel driver.

.DESCRIPTION
    Two-phase install:

    1. If the Root\GhostCOM device instance doesn't exist yet (fresh
       machine, or `bun run uninstall:driver` removed it), create it
       via scripts/create-root-device.ps1 - a devcon-free SetupAPI
       bootstrap. This also copies the INF into the driver store and
       binds it to the new device.

    2. If the device already exists, run pnputil /add-driver /install
       which both updates the driver store and reinstalls the package
       on the existing device.

    pnputil exits non-zero in several no-op-but-not-failure cases
    ("Added driver packages: 0" when the device is already up-to-date
    against the staged package), so we parse stdout for concrete
    success markers rather than trusting the exit code.

.PARAMETER TestSign
    Enable Windows test signing mode (requires reboot). Normally only
    needed on a fresh VM; the build script self-signs with
    GhostCOMTestCert which only works in test-signing mode.

.PARAMETER DriverPath
    Path to the directory containing ghostcom.sys and ghostcom.inf.
    Defaults to ../driver/windows/build/x64/Release.
#>

param(
    [switch]$TestSign,
    [string]$DriverPath = (Join-Path $PSScriptRoot "..\driver\windows\build\x64\Release")
)

$ErrorActionPreference = "Stop"

Write-Host "GhostCOM driver installer" -ForegroundColor Cyan
Write-Host "=========================" -ForegroundColor Cyan
Write-Host ""

# ── Verify driver files exist ──────────────────────────────────

$sysFile = Join-Path $DriverPath "ghostcom.sys"
$infFile = Join-Path $DriverPath "ghostcom.inf"

if (-not (Test-Path $sysFile)) {
    Write-Error "Driver binary not found at: $sysFile`nBuild the driver first with: bun run build:driver"
    exit 1
}

if (-not (Test-Path $infFile)) {
    Write-Error "Driver INF not found at: $infFile"
    exit 1
}

# ── Enable test signing if requested ───────────────────────────

if ($TestSign) {
    Write-Host "Enabling test signing mode..." -ForegroundColor Yellow
    bcdedit /set testsigning on
    Write-Host "Test signing enabled. A reboot is required for this to take effect." -ForegroundColor Yellow
    Write-Host ""
}

# ── Detect existing device instance ────────────────────────────

. (Join-Path $PSScriptRoot "root-device.ps1")
$existing = @(Get-GhostComRootDevice)
if ($existing.Count -gt 1) {
    Write-Error "Found $($existing.Count) Root\GhostCOM devices ($($existing -join ', ')); only one can work. Run uninstall-driver.ps1 to remove them all, then install again."
    exit 1
}

# ── Install ────────────────────────────────────────────────────

if ($existing.Count -eq 0) {
    # First-time install or post-uninstall - no Root\GhostCOM node exists,
    # and pnputil can't create one on its own. Fall back to our SetupAPI
    # bootstrap (the devcon-free devcon-install replacement).
    Write-Host "No existing Root\GhostCOM device - creating one via SetupAPI." -ForegroundColor Green

    $createScript = Join-Path $PSScriptRoot "create-root-device.ps1"
    if (-not (Test-Path $createScript)) {
        Write-Error "create-root-device.ps1 not found at $createScript"
        exit 1
    }

    & $createScript -InfPath $infFile
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to create root device (exit $LASTEXITCODE)."
        exit 1
    }
} else {
    Write-Host "Found existing device $($existing[0]) - updating its driver." -ForegroundColor Green

    $result = & pnputil /add-driver $infFile /install 2>&1 | Out-String
    Write-Host $result

    # pnputil exits non-zero on "Added driver packages: 0" (i.e. the
    # staged package matches the one already on the device - a no-op,
    # not a failure). Treat any of these stdout markers as success:
    $successMarkers = @(
        "Driver package added successfully",
        "Driver package installed on device",
        "Driver package is up-to-date on device"
    )
    $success = $false
    foreach ($marker in $successMarkers) {
        if ($result -match [regex]::Escape($marker)) {
            $success = $true
            break
        }
    }

    if (-not $success) {
        Write-Error @"
Driver installation failed.

Make sure:
1. You are running as Administrator
2. Test signing is enabled (run with -TestSign flag, then reboot)
3. The driver is properly signed (bun run build:driver signs by default)

To enable test signing:
    bcdedit /set testsigning on
    (reboot)
"@
        exit 1
    }
}

# ── Stage the child-PDO package ────────────────────────────────
#
# ghostcom.inf installs the bus (Root\GhostCOM). The COM-port children it
# enumerates are matched by a SEPARATE package, ghostcom-port.inf, and
# nothing here used to install it.
#
# On a machine where it is missing, the child devnode comes up as
#     class=(none)  status=Error  FriendlyName=(none)
# because no INF matches its hardware ID. Everything the driver writes
# itself still works -- SERIALCOMM, the \DosDevices symlink, opening
# COM<N> -- so the port looks fine to SerialPort.Open() and to
# GetPortNames(), and only the class-installer-dependent surfaces are
# missing: the Ports class, the FriendlyName, and therefore
# `Get-PnpDevice -Class Ports` and Win32_PnPEntity.
#
# That is exactly the split that showed up as enumeration.test.ts
# failing 2 of 5 in a fresh VM while passing 5 of 5 on this workstation
# -- where ghostcom-port.inf had been staged at some point in the past
# and simply never came back out. Install it here so a clean machine and
# a long-lived one agree.
$portInf = Join-Path $DriverPath "ghostcom-port.inf"
if (Test-Path $portInf) {
    Write-Host ""
    Write-Host "Staging child-PDO package ghostcom-port.inf..." -ForegroundColor Green
    $portResult = & pnputil /add-driver $portInf /install 2>&1 | Out-String
    Write-Host $portResult

    # Same non-zero-but-fine cases as above: a package identical to the
    # staged one reports "Added driver packages: 0".
    $portOk = $false
    foreach ($marker in @(
        "Driver package added successfully",
        "Driver package installed on device",
        "Driver package is up-to-date on device"
    )) {
        if ($portResult -match [regex]::Escape($marker)) { $portOk = $true; break }
    }
    if (-not $portOk) {
        Write-Warning @"
ghostcom-port.inf was not staged. COM-port children will enumerate with
no class and no FriendlyName, so they will be invisible to
Get-PnpDevice -Class Ports and Win32_PnPEntity even though opening
COM<N> still works.
"@
    }
} else {
    Write-Warning "ghostcom-port.inf not found next to ghostcom.inf. COM-port children will not join the Ports class."
}

Write-Host ""
Write-Host "Driver installed successfully!" -ForegroundColor Green
Write-Host ""
Write-Host "Verify with:" -ForegroundColor Cyan
Write-Host "  Get-PnpDevice -Class System | Where-Object FriendlyName -match GhostCOM"
Write-Host "  pnputil /enum-drivers | Select-String -Context 3 'GhostCOM'"
