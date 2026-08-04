#Requires -Version 5.1
<#
.SYNOPSIS
    Shared guard: at most one GhostCOM test VM runs on this host at a time.

.DESCRIPTION
    Dot-source this from any script that starts, deploys to, or tests
    against a VM:

        . (Join-Path $PSScriptRoot 'vm-guard.ps1')
        Enter-GcomVmLock -VMName $VMName -Activity 'deploy'

    A try/finally is NOT required. The lock is a named mutex, which
    Windows releases when the owning process exits -- including on
    Ctrl-C, a crash, or a host reset. The next caller inherits it via
    AbandonedMutexException and continues. Call Exit-GcomVmLock only
    when a long-running script wants to release early.

    Two independent layers, because they catch different failures:

    1. A machine-wide mutex (Global\GhostCOM-TestVM). Stops two of OUR
       scripts from interleaving -- without it, both could run the
       state check below, both see nothing running, and both start a VM.
       A check without a lock is a race, not a guard.

    2. A live Hyper-V state check. Catches a VM someone started by hand
       in Hyper-V Manager, which no amount of locking between our own
       scripts would ever see.

    Why it matters here specifically: these VMs test a kernel driver
    that bugchecks on purpose. Two of them sharing the host means two
    sets of PowerShell Direct sessions, two differencing chains off one
    parent VHDX, and a bugcheck in one run corrupting the other's
    results with no way to tell which run produced what.

.NOTES
    Identification is by VM name OR by the marker written into VM Notes
    (see Set-GcomVmMarker). Name matching alone would miss a renamed VM;
    the marker alone would miss VMs created before this existed. Both.
#>

Set-StrictMode -Version Latest

$script:GcomVmMutexName = 'Global\GhostCOM-TestVM'
$script:GcomVmMarker    = 'GHOSTCOM-TEST-VM'
$script:GcomVmMutex     = $null
$script:GcomVmLockInfo  = Join-Path $env:ProgramData 'GhostCOM\vm-lock.json'

function Set-GcomVmMarker {
    <#
    .SYNOPSIS
        Stamp a VM as a GhostCOM test VM, so the guard finds it by
        identity rather than by guessing at its name.
    #>
    param([Parameter(Mandatory)][string]$VMName)

    $vm = Get-VM -Name $VMName -ErrorAction SilentlyContinue
    if (-not $vm) { return }

    $notes = if ($vm.Notes) { $vm.Notes } else { '' }
    if ($notes -notmatch [regex]::Escape($script:GcomVmMarker)) {
        $stamp = "$script:GcomVmMarker`nCreated by scripts/new-test-vm.ps1. Safe to delete."
        Set-VM -Name $VMName -Notes (($notes, $stamp | Where-Object { $_ }) -join "`n")
    }
}

function Get-GcomTestVM {
    <#
    .SYNOPSIS
        Every VM on this host that looks like a GhostCOM test VM.
    #>
    Get-VM -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -like '*GhostCOM*' -or
        ($_.Notes -and $_.Notes -match [regex]::Escape($script:GcomVmMarker))
    }
}

function Assert-GcomSingleVM {
    <#
    .SYNOPSIS
        Throw if any GhostCOM test VM other than $VMName is running.
    .PARAMETER VMName
        The VM this run intends to use. It is allowed to be running --
        that is the normal case for a repeat deploy.
    #>
    param(
        [Parameter(Mandatory)][string]$VMName,
        [switch]$AllowRunning
    )

    $others = @(Get-GcomTestVM |
        Where-Object { $_.Name -ne $VMName -and $_.State -ne 'Off' })

    if ($others.Count -gt 0) {
        $list = ($others | ForEach-Object { "  $($_.Name)  [$($_.State)]" }) -join "`n"
        throw @"
Another GhostCOM test VM is already running on this host:

$list

Only one may run at a time -- they share a parent VHDX and a driver that
bugchecks on purpose, so a second VM makes results ambiguous at best.

Stop it first:
  Stop-VM -Name '$($others[0].Name)' -Force
"@
    }

    if (-not $AllowRunning) { return }
}

function Enter-GcomVmLock {
    <#
    .SYNOPSIS
        Take the machine-wide VM lock and assert no other test VM runs.
    .PARAMETER TimeoutSeconds
        How long to wait for another run to finish. 0 = fail immediately.
    #>
    param(
        [Parameter(Mandatory)][string]$VMName,
        [string]$Activity = 'vm',
        [int]$TimeoutSeconds = 0
    )

    if ($script:GcomVmMutex) { throw "VM lock already held by this process." }

    $created = $false
    $mutex = New-Object System.Threading.Mutex($false, $script:GcomVmMutexName, [ref]$created)

    $acquired = $false
    try {
        $acquired = $mutex.WaitOne([TimeSpan]::FromSeconds($TimeoutSeconds))
    } catch [System.Threading.AbandonedMutexException] {
        # Previous holder died without releasing -- typically a script
        # killed mid-run, or a host reset while a VM was under test. The
        # lock is ours now; the state check below still has to pass, so
        # inheriting an abandoned lock cannot let a second VM slip by.
        $acquired = $true
        Write-Warning "Previous VM lock holder exited without releasing it. Continuing."
    }

    if (-not $acquired) {
        # The lock file is only a diagnostic -- the mutex is the real
        # lock. Check the recorded PID is actually alive before naming
        # it, or a stale file sends people hunting a process that exited
        # days ago.
        $holder = 'unknown'
        if (Test-Path $script:GcomVmLockInfo) {
            try {
                $j = Get-Content $script:GcomVmLockInfo -Raw | ConvertFrom-Json
                $alive = [bool](Get-Process -Id $j.pid -ErrorAction SilentlyContinue)
                $holder = "pid $($j.pid)$(if (-not $alive) { ' (NOT RUNNING - stale record)' }), " +
                          "$($j.activity) on '$($j.vmName)', since $($j.startedUtc) UTC"
            } catch { }
        }
        $mutex.Dispose()
        throw @"
Another GhostCOM VM run holds the host lock ($holder).

Only one VM run at a time on this machine. Wait for it to finish, or if
you are certain it is dead, stop any running test VM and retry:
  Get-VM | Where-Object Name -like '*GhostCOM*'
"@
    }

    $script:GcomVmMutex = $mutex

    try {
        Assert-GcomSingleVM -VMName $VMName
    } catch {
        Exit-GcomVmLock
        throw
    }

    $dir = Split-Path $script:GcomVmLockInfo -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [ordered]@{
        pid        = $PID
        activity   = $Activity
        vmName     = $VMName
        startedUtc = (Get-Date).ToUniversalTime().ToString('s')
    } | ConvertTo-Json | Set-Content -Path $script:GcomVmLockInfo -Encoding UTF8
}

function Exit-GcomVmLock {
    if (-not $script:GcomVmMutex) { return }
    try { $script:GcomVmMutex.ReleaseMutex() } catch { }
    $script:GcomVmMutex.Dispose()
    $script:GcomVmMutex = $null
    Remove-Item $script:GcomVmLockInfo -Force -ErrorAction SilentlyContinue
}
