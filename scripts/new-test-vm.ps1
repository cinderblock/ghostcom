#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    Create a throwaway driver-test VM from a golden image, in seconds.

.DESCRIPTION
    Builds a Gen2 VM whose disk is a *differencing* VHDX chained to the
    golden image produced by build-vm-image.ps1. Creating one writes a
    few megabytes instead of copying tens of gigabytes, so a fresh,
    known-good VM costs about a second.

    That is the point for kernel work: when a driver bugchecks the guest
    or wedges its PnP state, the recovery is to delete the VM and make
    another rather than to nurse the broken one back to health.

    The VM boots with Secure Boot OFF (required for test signing) and
    the golden image already has testsigning=on baked into its BCD, so
    it is ready to load a self-signed driver on first boot.

    Everything is driven over PowerShell Direct (VMBus), so the guest
    needs no working network for the deploy scripts to reach it.

.PARAMETER Name
    VM name. Defaults to GhostCOM-Test.

.PARAMETER BaseImage
    Golden VHDX to branch from. If omitted, picks the newest
    ghostcom-base-*.vhdx in the Hyper-V host's virtual hard disk path.

.PARAMETER MemoryGB
    Startup memory. Dynamic memory is enabled with this as the ceiling.

.PARAMETER CPUs
    Virtual processor count. Defaults to half the host's logical
    processors, clamped to 2..8.

.PARAMETER SwitchName
    Virtual switch to attach. Defaults to "Default Switch" when present.
    Pass "" (empty) for a VM with no network adapter at all - the deploy
    path does not need one.

.PARAMETER Replace
    Delete an existing VM of the same name (and its differencing disk)
    before creating this one.

.PARAMETER NoStart
    Create the VM but leave it off.

.EXAMPLE
    .\new-test-vm.ps1
    Newest golden image, default name, started and waited for.

.EXAMPLE
    .\new-test-vm.ps1 -Name GhostCOM-Scratch -Replace
    Recycle a VM that a bugcheck left in a bad state.
#>

[CmdletBinding()]
param(
    [string]$Name = 'GhostCOM-Test',

    [string]$BaseImage,

    [ValidateRange(2, 64)]
    [int]$MemoryGB = 4,

    [ValidateRange(1, 64)]
    [int]$CPUs,

    [string]$SwitchName,

    [switch]$Replace,

    [switch]$NoStart,

    # Must match what build-vm-image.ps1 baked into the image; used for
    # PowerShell Direct to detect real readiness (see the wait loop).
    [string]$AdminUser = 'gcom',

    [string]$AdminPassword = 'GhostCOM!23',

    [ValidateRange(1, 120)]
    [int]$ReadyTimeoutMinutes = 20
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'vm-guard.ps1')

Write-Host "GhostCOM test VM: $Name" -ForegroundColor Cyan
Write-Host '=======================' -ForegroundColor Cyan

# Claim the host before touching Hyper-V at all. Creating a VM is the one
# operation that can leave a SECOND test VM running, so the guard has to
# come before -Replace tears anything down, not just before Start-VM.
Enter-GcomVmLock -VMName $Name -Activity 'new-test-vm'

# ── Resolve the golden image ───────────────────────────────────
$imageRoot = $null
try { $imageRoot = (Get-VMHost -ErrorAction Stop).VirtualHardDiskPath } catch { }
if (-not $imageRoot) {
    $imageRoot = Join-Path $env:PUBLIC 'Documents\Hyper-V\Virtual Hard Disks'
}

if (-not $BaseImage) {
    $BaseImage = Get-ChildItem -LiteralPath $imageRoot -Filter 'ghostcom-base-*.vhdx' `
                               -File -ErrorAction SilentlyContinue |
                 Sort-Object Name -Descending |
                 Select-Object -First 1 -ExpandProperty FullName
}

if (-not $BaseImage -or -not (Test-Path -LiteralPath $BaseImage)) {
    throw @"
No golden image found in $imageRoot.

Build one first (once per Windows build, takes several minutes):
    .\scripts\build-vm-image.ps1

Or point at an existing image with -BaseImage.
"@
}
Write-Host "Base image: $BaseImage" -ForegroundColor Gray

# A differencing child is invalidated if its parent is modified, so the
# base is expected to be read-only. Warn rather than fail — someone may
# be branching from an image built elsewhere.
if (-not (Get-Item -LiteralPath $BaseImage).IsReadOnly) {
    Write-Warning "Base image is writable. If anything boots or edits it, every child VM breaks. Consider: Set-ItemProperty '$BaseImage' IsReadOnly `$true"
}

# ── Replace an existing VM ─────────────────────────────────────
$existing = Get-VM -Name $Name -ErrorAction SilentlyContinue
if ($existing) {
    if (-not $Replace) {
        throw "VM '$Name' already exists. Pass -Replace to recycle it, or choose another -Name."
    }
    Write-Host "Removing existing VM '$Name'..." -ForegroundColor Yellow

    # Capture disk paths before the VM record goes away, so the
    # differencing children can be deleted too. Leaving them behind is
    # how a host slowly fills with orphaned AVHDX chains.
    $oldDisks = @(Get-VMHardDiskDrive -VMName $Name | Select-Object -ExpandProperty Path)

    if ($existing.State -ne 'Off') { Stop-VM -Name $Name -TurnOff -Force }
    Remove-VMSnapshot -VMName $Name -ErrorAction SilentlyContinue
    Remove-VM -Name $Name -Force

    foreach ($d in $oldDisks) {
        # Only ever delete a differencing disk, never a base image —
        # a mis-set -BaseImage should not be able to destroy the golden.
        if (-not (Test-Path -LiteralPath $d)) { continue }
        $vhd = Get-VHD -Path $d -ErrorAction SilentlyContinue
        if ($vhd -and $vhd.VhdType -eq 'Differencing') {
            Write-Host "  Deleting differencing disk $d" -ForegroundColor DarkGray
            Remove-Item -LiteralPath $d -Force
        } else {
            Write-Warning "Leaving non-differencing disk in place: $d"
        }
    }
}

# ── Create the differencing disk ───────────────────────────────
$vmRoot = $null
try { $vmRoot = (Get-VMHost -ErrorAction Stop).VirtualMachinePath } catch { }
if (-not $vmRoot) { $vmRoot = Join-Path $env:PUBLIC 'Documents\Hyper-V' }

$vmDir = Join-Path $vmRoot $Name
New-Item -ItemType Directory -Path $vmDir -Force | Out-Null

$diffPath = Join-Path $vmDir "$Name.vhdx"
if (Test-Path -LiteralPath $diffPath) {
    Remove-Item -LiteralPath $diffPath -Force
}

Write-Host 'Creating differencing disk...'
New-VHD -Path $diffPath -ParentPath $BaseImage -Differencing | Out-Null

# ── Create and configure the VM ────────────────────────────────
if (-not $PSBoundParameters.ContainsKey('CPUs')) {
    $logical = [int]$env:NUMBER_OF_PROCESSORS
    $CPUs = [Math]::Max(2, [Math]::Min(8, [Math]::Floor($logical / 2)))
}

if (-not $PSBoundParameters.ContainsKey('SwitchName')) {
    $SwitchName = if (Get-VMSwitch -Name 'Default Switch' -ErrorAction SilentlyContinue) {
        'Default Switch'
    } else { '' }
}

Write-Host "Creating VM (Gen2, ${MemoryGB}GB, $CPUs vCPU)..."
$newVmArgs = @{
    Name               = $Name
    Generation         = 2
    MemoryStartupBytes = $MemoryGB * 1GB
    VHDPath            = $diffPath
    Path               = $vmRoot
}
$vm = New-VM @newVmArgs

if ($SwitchName) {
    Connect-VMNetworkAdapter -VMName $Name -SwitchName $SwitchName
    Write-Host "  Network: $SwitchName" -ForegroundColor Gray
} else {
    Remove-VMNetworkAdapter -VMName $Name -ErrorAction SilentlyContinue
    Write-Host '  Network: none (PowerShell Direct only)' -ForegroundColor Gray
}

Set-VM -Name $Name `
    -ProcessorCount $CPUs `
    -DynamicMemory `
    -MemoryMinimumBytes 2GB `
    -MemoryMaximumBytes ($MemoryGB * 1GB) `
    -AutomaticCheckpointsEnabled $false `
    -CheckpointType Standard

# Secure Boot OFF is mandatory: a test-signed driver will not load with
# it on, regardless of the testsigning BCD flag.
Set-VMFirmware -VMName $Name -EnableSecureBoot Off

Enable-VMIntegrationService -VMName $Name -Name 'Guest Service Interface'

Write-Host '  Secure Boot: Off, Guest Services: on' -ForegroundColor Gray

# ── Baseline checkpoint ────────────────────────────────────────
#
# Taken before the VM has ever run, so there is always a pristine point
# to roll back to after a driver bugchecks the guest. Cheaper than
# recreating the VM when the golden image is on slow storage.
if (-not $NoStart) {
    Write-Host 'Starting VM...'
    Start-VM -Name $Name

    Write-Host 'Waiting for the guest to finish first-boot provisioning...' -ForegroundColor Yellow
    Write-Host '  (first boot of a fresh image runs specialize + OOBE; later boots are quick)' -ForegroundColor DarkGray

    # Two distinct signals, and the difference matters. The heartbeat
    # goes OK about 45 seconds in, while the guest is still inside OOBE
    # logged on as the temporary 'defaultuser0' account and the
    # FirstLogonCommands are still queued in RunOnce. Treating the
    # heartbeat as "ready" hands back a VM that is not actually
    # provisioned - measured here at ~45s heartbeat vs ~4min real
    # readiness.
    #
    # C:\ghostcom-image-ready.txt is written by the last
    # FirstLogonCommand, so it is the signal that OOBE finished, the
    # real account is logged on, and every provisioning command ran.
    $cred = New-Object System.Management.Automation.PSCredential(
        $AdminUser, (ConvertTo-SecureString $AdminPassword -AsPlainText -Force))

    $deadline = (Get-Date).AddMinutes($ReadyTimeoutMinutes)
    $sawHeartbeat = $false
    $ready = $false

    while ((Get-Date) -lt $deadline) {
        if (-not $sawHeartbeat) {
            $hb = Get-VMIntegrationService -VMName $Name -Name Heartbeat -ErrorAction SilentlyContinue
            if ($hb -and $hb.PrimaryStatusDescription -eq 'OK') {
                $sawHeartbeat = $true
                Write-Host '  Heartbeat OK - guest kernel is up, OOBE still running.' -ForegroundColor DarkGray
            }
        } else {
            # PowerShell Direct works over VMBus, so this needs no guest
            # networking. It throws until the account exists and is
            # logged on, which is itself part of the signal.
            $marker = $null
            try {
                $marker = Invoke-Command -VMName $Name -Credential $cred -ErrorAction Stop `
                              -ScriptBlock { Test-Path C:\ghostcom-image-ready.txt }
            } catch { }
            if ($marker) { $ready = $true; break }
        }
        Start-Sleep -Seconds 10
    }

    # A timeout used to be a warning, which meant the script exited 0
    # handing back a VM that never finished provisioning. Everything
    # downstream then failed with a confusing PowerShell Direct error
    # instead of "the guest never came up". Fail here, where the cause
    # is still obvious.
    if (-not $ready) {
        $why = if ($sawHeartbeat) {
            "booted but did not finish provisioning"
        } else {
            "never reported a heartbeat"
        }
        throw "Guest $why within $ReadyTimeoutMinutes minutes. Look at the console: vmconnect localhost '$Name'"
    }
    Write-Host '  Guest provisioned and logged on.' -ForegroundColor Green

    # ── Baseline checkpoint ────────────────────────────────────
    #
    # This is the point the comment above has always described and the
    # script never actually reached: provisioned, logged on, and no
    # driver installed yet. Taking it here rather than printing
    # instructions is what makes an automated run able to recover from a
    # bugcheck without a human.
    #
    # Named 'clean' because every doc and every rollback instruction in
    # this repo references that name.
    if (-not (Get-VMSnapshot -VMName $Name -Name 'clean' -ErrorAction SilentlyContinue)) {
        Write-Host "Taking baseline checkpoint 'clean'..." -ForegroundColor Yellow
        Checkpoint-VM -Name $Name -SnapshotName 'clean'
        Write-Host "  Checkpoint 'clean' taken." -ForegroundColor Green
    }
}

# Stamp it, so the concurrency guard recognises this VM even if someone
# renames it away from the *GhostCOM* pattern.
Set-GcomVmMarker -VMName $Name

Write-Host ''
Write-Host "VM '$Name' ready." -ForegroundColor Green
Write-Host "  Disk:   $diffPath (differencing off $(Split-Path -Leaf $BaseImage))"
Write-Host '  Console: vmconnect localhost ' -NoNewline; Write-Host "'$Name'"
if (-not $NoStart) {
    Write-Host "  Baseline checkpoint 'clean' taken automatically."
}
Write-Host ''
Write-Host 'Next:' -ForegroundColor Cyan
Write-Host "  .\scripts\provision-test-vm.ps1 -VMName '$Name'"
Write-Host "  .\scripts\run-tests-in-vm.ps1   -VMName '$Name'"
Write-Host ''
Write-Host 'Roll back manually after a bugcheck (run-tests-in-vm does this for you):' -ForegroundColor Cyan
Write-Host "  Restore-VMSnapshot -VMName '$Name' -Name 'clean' -Confirm:`$false"
Write-Host 'Or recycle it entirely:' -ForegroundColor Cyan
Write-Host "  .\scripts\new-test-vm.ps1 -Name '$Name' -Replace"
