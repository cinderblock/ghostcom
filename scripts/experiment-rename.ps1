#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Experiment 0 from plans/com-number-decoupling.md -- empirically verify
    what msports does to our driver's user-facing artifacts when a user
    renames a GhostCOM port via Device Manager.

.DESCRIPTION
    Creates a virtual COM port at the requested number, snapshots every
    artifact that the plan's design hinges on, pauses for the operator to
    rename the port in Device Manager, snapshots the same artifacts
    again, and diffs the two.

    The questions this script is trying to answer (see the plan):

      Q1. Does msports rewrite our SERIALCOMM entry?
          ( HKLM\HARDWARE\DEVICEMAP\SERIALCOMM\\Device\GCOMSerial<N> )

      Q2. Does msports create \DosDevices\COM<new> for us, or leave the
          namespace alone?

      Q3. Is there any PnP / WMI notification beyond the registry write
          to PortName?

      Q4. What happens when the target COM number is already claimed in
          ComDB? (Exercised manually -- try renaming to a known-taken
          number during the experiment.)

    The before/after snapshots and the diff are written to
    experiments\rename-<timestamp>\ so the findings outlive the shell.

.PARAMETER ComNumber
    The COM number to create at. Default 54 -- deliberately high to avoid
    colliding with real hardware on the test VM.

.PARAMETER KeepPort
    Don't destroy the port at the end. Useful if you want to inspect
    state further with winobj / Sysinternals after the diff.

.PARAMETER OutputDir
    Override the output directory. Default: <repo>\experiments.

.PARAMETER SetupApiLogPath
    Override where to look for setupapi.dev.log. Default: C:\Windows\INF.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\experiment-rename.ps1
    # Creates COM54, prompts you to rename, then diffs.

.EXAMPLE
    .\scripts\experiment-rename.ps1 -ComNumber 64 -KeepPort
    # Creates COM64, keeps it around after the experiment for manual probing.
#>

param(
    [int]$ComNumber = 54,
    [switch]$KeepPort,
    [string]$OutputDir,
    [string]$SetupApiLogPath = (Join-Path $env:SystemRoot "INF\setupapi.dev.log")
)

$ErrorActionPreference = "Stop"

# -- Paths ------------------------------------------------------

$projectRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$helperScript = Join-Path $PSScriptRoot "experiment-rename-helper.ts"

if (-not (Test-Path $helperScript)) {
    Write-Error "Helper script not found: $helperScript"
    exit 1
}

if (-not $OutputDir) {
    $OutputDir = Join-Path $projectRoot "experiments"
}
$runStamp = Get-Date -Format "yyyyMMdd-HHmmss"
$runDir = Join-Path $OutputDir "rename-$runStamp"
New-Item -ItemType Directory -Path $runDir -Force | Out-Null

$transcript = Join-Path $runDir "log.txt"
Start-Transcript -Path $transcript -Force | Out-Null

Write-Host "GhostCOM rename experiment (Experiment 0)" -ForegroundColor Cyan
Write-Host "=========================================" -ForegroundColor Cyan
Write-Host "Run directory : $runDir"
Write-Host "Helper script : $helperScript"
Write-Host ""

# -- P/Invoke helpers -------------------------------------------

$nativeSource = @'
using System;
using System.Runtime.InteropServices;

public static class DosNs {
    // QueryDosDevice("COM54", buf, len) -> MULTI_SZ of NT targets of \GLOBAL??\COM54.
    //
    // The buffer is written as an array of wchar_t, NOT a C string, because
    // MULTI_SZ contains embedded \0 separators. Using StringBuilder is wrong
    // here: the P/Invoke marshaller copies back only up to the first \0,
    // so sb.Length ends up truncated while the native return value covers
    // the whole MULTI_SZ -- sb.ToString(0, (int)n) then throws
    // ArgumentOutOfRangeException. A char[] buffer sidesteps this: the
    // marshaller just memcpy's ucchMax wide chars back, nulls and all.
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint QueryDosDeviceW(
        string lpDeviceName,
        [Out] char[] lpTargetPath,
        uint ucchMax);

    /// Returns the MULTI_SZ target(s) of \GLOBAL??\<name>, or null if
    /// ERROR_FILE_NOT_FOUND (2). Any other win32 error is thrown.
    public static string[] Resolve(string name) {
        char[] buf = new char[4096];
        uint n = QueryDosDeviceW(name, buf, (uint)buf.Length);
        if (n == 0) {
            int err = Marshal.GetLastWin32Error();
            if (err == 2) return null;       // ERROR_FILE_NOT_FOUND
            throw new System.ComponentModel.Win32Exception(err);
        }
        // `n` is the number of TCHARs written INCLUDING the MULTI_SZ
        // double-null terminator. Clamp defensively in case the kernel
        // ever reports > buffer size (it shouldn't, but we don't want a
        // range exception if it does).
        int len = (int)n;
        if (len > buf.Length) len = buf.Length;
        string raw = new string(buf, 0, len);
        string[] parts = raw.Split('\0');
        var list = new System.Collections.Generic.List<string>();
        foreach (var p in parts) if (!string.IsNullOrEmpty(p)) list.Add(p);
        return list.ToArray();
    }
}
'@

Add-Type -TypeDefinition $nativeSource -Language CSharp -ErrorAction Stop

# -- Helper invocation wrapper ----------------------------------

function Invoke-Helper {
    # `$Args` is an automatic PowerShell variable -- don't shadow it.
    param([string[]]$HelperArgs)
    Push-Location $projectRoot
    try {
        # `2>&1` folds stderr so the caller gets everything; we then
        # separate by exit code.
        $raw = & bun run $helperScript @HelperArgs 2>&1
        $exit = $LASTEXITCODE
        if ($exit -ne 0) {
            throw "helper failed (exit $exit): $($raw -join "`n")"
        }
        # Last line of stdout is JSON; earlier lines (if any) are noise.
        $jsonLine = ($raw | Where-Object { $_ -match '^\s*[\{\[]' } | Select-Object -Last 1)
        if (-not $jsonLine) {
            throw "helper produced no JSON output: $($raw -join "`n")"
        }
        return ($jsonLine | ConvertFrom-Json)
    } finally {
        Pop-Location
    }
}

# -- State capture ----------------------------------------------

function Get-SerialCommEntries {
    # HKLM\HARDWARE\DEVICEMAP\SERIALCOMM maps \Device\<x> -> "COM<N>".
    $key = "HKLM:\HARDWARE\DEVICEMAP\SERIALCOMM"
    if (-not (Test-Path $key)) { return @{} }
    $props = Get-ItemProperty -Path $key
    $out = [ordered]@{}
    foreach ($p in $props.PSObject.Properties) {
        if ($p.Name -like "PS*") { continue }
        $out[$p.Name] = $p.Value
    }
    return $out
}

function Get-ComDbClaimedNumbers {
    # Bitmap where bit i represents COM(i+1). Return the list of claimed
    # COM numbers plus a hex dump of the raw bytes for forensic compare.
    $key = "HKLM:\SYSTEM\CurrentControlSet\Control\COM Name Arbiter"
    if (-not (Test-Path $key)) {
        return [ordered]@{ bytesHex = $null; claimed = @() }
    }
    $val = (Get-ItemProperty -Path $key -Name ComDB -ErrorAction SilentlyContinue).ComDB
    if (-not $val) {
        return [ordered]@{ bytesHex = $null; claimed = @() }
    }
    $claimed = @()
    for ($i = 0; $i -lt $val.Length; $i++) {
        $byte = $val[$i]
        for ($b = 0; $b -lt 8; $b++) {
            if (($byte -band (1 -shl $b)) -ne 0) {
                $claimed += ($i * 8 + $b + 1)
            }
        }
    }
    return [ordered]@{
        bytesHex = ($val | ForEach-Object { $_.ToString("X2") }) -join ""
        claimed  = $claimed
    }
}

function Wait-PortReady {
    # Poll until the PDO for this port is PRESENT, started without a
    # problem, and has Device Parameters\PortName populated. The driver's
    # create IOCTL returns as soon as WDF's PDO is live, which is BEFORE
    # PnP has finished asking for IDs / running the msports class
    # installer / writing PortName. Without a started device there is no
    # renameable Device Manager entry, so the experiment's core
    # assumption fails.
    #
    # Matching the PDO is trickier than it looks, and two subtleties both
    # bit the first run of this experiment:
    #
    #  1. The driver calls WdfPdoInitAssignInstanceID with the bare port
    #     number ("90"), but PnP does NOT use that verbatim -- it composes
    #     a bus-relative devnode name, so the real InstanceId looks like
    #     `GCOM\COMPORT\1&431A56F&1&90`. An `-eq 'GCOM\COMPORT\90'` test
    #     can never match. We suffix-match on `*&<InternalId>` instead.
    #     (`*&90` cannot collide with `...&190`: the pattern requires a
    #     literal `&` immediately before the digits.)
    #
    #  2. That middle segment changes per driver-install generation, so
    #     stale devnodes from earlier sessions share the same `&<N>`
    #     suffix and WOULD match the pattern. Filtering to -PresentOnly
    #     eliminates them: phantoms are not present.
    #
    # Status is checked too, not just existence. The first run's COM54
    # devnode existed with PortName written but sat at Status=Error with
    # no FriendlyName -- present in the registry, useless in the UI.
    param(
        [int]$InternalId,
        [int]$TimeoutSec = 20
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $last = [ordered]@{
        instanceId  = $null      # resolved once found; null until then
        matchPattern = "GCOM\COMPORT\*&$InternalId"
        pdoFound    = $false
        present     = $false
        status      = $null
        problem     = $null
        friendly    = $null
        portName    = $null
        ready       = $false
        waitedSec   = 0.0
    }
    $start = Get-Date
    while ((Get-Date) -lt $deadline) {
        $pdo = Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
            Where-Object { $_.InstanceId -like $last.matchPattern } |
            Select-Object -First 1
        if ($pdo) {
            $last.pdoFound   = $true
            $last.present    = $true
            $last.instanceId = $pdo.InstanceId
            $last.status     = "$($pdo.Status)"
            $last.problem    = "$($pdo.Problem)"
            $last.friendly   = $pdo.FriendlyName
            $paramsKey = "HKLM:\SYSTEM\CurrentControlSet\Enum\$($pdo.InstanceId)\Device Parameters"
            if (Test-Path $paramsKey) {
                $pn = (Get-ItemProperty -Path $paramsKey -Name PortName -ErrorAction SilentlyContinue).PortName
                if ($pn -and $last.status -eq "OK") {
                    $last.portName  = $pn
                    $last.ready     = $true
                    $last.waitedSec = [Math]::Round(((Get-Date) - $start).TotalSeconds, 2)
                    return $last
                }
                if ($pn) { $last.portName = $pn }
            }
        }
        Start-Sleep -Milliseconds 250
    }
    # Fall back to a non-present lookup purely so the failure dump can say
    # "the devnode exists but isn't present/started" rather than "not found".
    if (-not $last.pdoFound) {
        $ghost = Get-PnpDevice -ErrorAction SilentlyContinue |
            Where-Object { $_.InstanceId -like $last.matchPattern } |
            Select-Object -First 1
        if ($ghost) {
            $last.pdoFound   = $true
            $last.present    = $false
            $last.instanceId = $ghost.InstanceId
            $last.status     = "$($ghost.Status)"
            $last.problem    = "$($ghost.Problem)"
            $last.friendly   = $ghost.FriendlyName
        }
    }
    $last.waitedSec = [Math]::Round(((Get-Date) - $start).TotalSeconds, 2)
    return $last
}

function Get-GcomPdoInstances {
    # Enumerate every devnode the driver has ever created under the GCOM
    # enumerator. InstanceId is PnP-composed as
    # "GCOM\COMPORT\1&<parent-hash>&<generation>&<InternalId>" -- see the
    # long note in Wait-PortReady.
    #
    # Non-present devnodes (phantoms from earlier sessions) are kept
    # deliberately: if msports were to spawn or resurrect a devnode during
    # a rename, excluding them would hide it. `present` is recorded per
    # entry so the diff stays interpretable instead of drowning in ghosts.
    $devs = Get-PnpDevice -ErrorAction SilentlyContinue |
        Where-Object { $_.InstanceId -like 'GCOM\COMPORT\*' }
    $out = @()
    foreach ($d in $devs) {
        $devParamsKey = "HKLM:\SYSTEM\CurrentControlSet\Enum\$($d.InstanceId)\Device Parameters"
        $params = [ordered]@{}
        if (Test-Path $devParamsKey) {
            $p = Get-ItemProperty -Path $devParamsKey
            foreach ($pp in $p.PSObject.Properties) {
                if ($pp.Name -like "PS*") { continue }
                $params[$pp.Name] = $pp.Value
            }
        }
        $out += [ordered]@{
            instanceId   = $d.InstanceId
            present      = [bool]$d.Present
            friendlyName = $d.FriendlyName
            status       = "$($d.Status)"
            problem      = "$($d.Problem)"
            class        = $d.Class
            devParams    = $params
        }
    }
    return $out
}

function Get-DosSymlinkRange {
    # Resolve \GLOBAL??\COM<n> for n in [Lo, Hi], plus \GLOBAL??\GCOM<n>
    # (the companion side). QueryDosDevice is cheap, so scan a wide
    # range -- we can't know up-front what number the user will rename
    # to, and missing a number defeats the whole Q2 comparison.
    #
    # Only COM<n> entries that resolve to SOMETHING are recorded, so
    # the output stays focused on what's actually alive in the
    # namespace; the full COM<n>=null matrix would dwarf the signal.
    # Companion (\GCOM<n>) entries follow the same rule.
    param(
        [int]$Lo = 1,
        [int]$Hi = 256
    )
    $out = [ordered]@{}
    for ($i = $Lo; $i -le $Hi; $i++) {
        $targets = [DosNs]::Resolve("COM$i")
        if ($null -ne $targets) { $out["COM$i"] = $targets }
    }
    for ($i = $Lo; $i -le $Hi; $i++) {
        $targets = [DosNs]::Resolve("GCOM$i")
        if ($null -ne $targets) { $out["GCOM$i"] = $targets }
    }
    return $out
}

function Get-SetupApiTail {
    param([long]$StartByte = 0)
    if (-not (Test-Path $SetupApiLogPath)) {
        return [ordered]@{ available = $false; length = 0; tail = "" }
    }
    $fi = Get-Item $SetupApiLogPath
    $len = $fi.Length
    $tail = ""
    if ($len -gt $StartByte) {
        # setupapi.dev.log is ANSI/UTF-8 ASCII. Read as bytes, decode.
        $fs = [System.IO.File]::Open($SetupApiLogPath, "Open", "Read", "ReadWrite")
        try {
            [void]$fs.Seek($StartByte, "Begin")
            $buf = New-Object byte[] ($len - $StartByte)
            [void]$fs.Read($buf, 0, $buf.Length)
            $tail = [System.Text.Encoding]::UTF8.GetString($buf)
        } finally {
            $fs.Close()
        }
    }
    return [ordered]@{ available = $true; length = $len; tail = $tail }
}

function Get-PnpEventsSince {
    param([datetime]$Since)
    $channels = @(
        "Microsoft-Windows-Kernel-PnP/Configuration",
        "Microsoft-Windows-UserPnp/DeviceInstall"
    )
    $all = @()
    foreach ($ch in $channels) {
        try {
            $events = Get-WinEvent -FilterHashtable @{
                LogName   = $ch
                StartTime = $Since
            } -ErrorAction SilentlyContinue
            foreach ($e in $events) {
                $all += [ordered]@{
                    channel     = $ch
                    timeCreated = $e.TimeCreated.ToString("o")
                    id          = $e.Id
                    level       = "$($e.LevelDisplayName)"
                    provider    = $e.ProviderName
                    message     = $e.Message
                }
            }
        } catch {
            # Some channels may not exist on every Windows SKU; ignore.
        }
    }
    # Oldest first for readable diffs.
    return ($all | Sort-Object -Property timeCreated)
}

function Capture-State {
    # SetupApiStart: byte offset into setupapi.dev.log from which to
    # start reading. For the BEFORE snapshot pass the current file
    # length (no delta yet); for the AFTER snapshot pass the same
    # offset, so the tail contains only bytes written during the
    # rename. Passing 0 would dump the full log, which is huge and
    # unrelated.
    param([string]$Label, [long]$SetupApiStart)
    Write-Host "[$Label] capturing state..." -ForegroundColor Cyan
    $state = [ordered]@{
        label                = $Label
        timestamp            = (Get-Date).ToString("o")
        serialComm           = Get-SerialCommEntries
        comDb                = Get-ComDbClaimedNumbers
        gcomPdoInstances     = Get-GcomPdoInstances
        dosSymlinks          = Get-DosSymlinkRange -Lo 1 -Hi 256
        driverListPorts      = (Invoke-Helper -HelperArgs @("list"))
        setupApiLog          = Get-SetupApiTail -StartByte $SetupApiStart
    }
    return $state
}

function Write-StateJson {
    param([string]$Name, $State)
    $path = Join-Path $runDir "$Name.json"
    # Depth needs to be generous -- nested ordered hashtables + event arrays.
    $State | ConvertTo-Json -Depth 10 | Set-Content -Path $path -Encoding UTF8
    Write-Host "  wrote $path"
    return $path
}

# -- Diff helpers -----------------------------------------------

function Format-DiffSection {
    param([string]$Title, $Before, $After)
    $out = New-Object System.Collections.Generic.List[string]
    $out.Add("## $Title") | Out-Null
    $out.Add("") | Out-Null

    $beforeJson = ($Before | ConvertTo-Json -Depth 10)
    $afterJson  = ($After  | ConvertTo-Json -Depth 10)

    if ($beforeJson -eq $afterJson) {
        $out.Add("(unchanged)") | Out-Null
        $out.Add("") | Out-Null
        return $out.ToArray()
    }

    $out.Add("BEFORE:") | Out-Null
    $out.Add($beforeJson) | Out-Null
    $out.Add("") | Out-Null
    $out.Add("AFTER:") | Out-Null
    $out.Add($afterJson) | Out-Null
    $out.Add("") | Out-Null
    return $out.ToArray()
}

function Format-FullDiff {
    param($BeforeState, $AfterState)
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("# Rename experiment diff") | Out-Null
    $lines.Add("") | Out-Null
    $lines.Add("Before: $($BeforeState.timestamp)") | Out-Null
    $lines.Add("After : $($AfterState.timestamp)") | Out-Null
    $lines.Add("") | Out-Null

    $lines.AddRange(
        [string[]](Format-DiffSection "SERIALCOMM (Q1)" $BeforeState.serialComm $AfterState.serialComm)
    )
    $lines.AddRange(
        [string[]](Format-DiffSection "\DosDevices\COM<N> / \GCOM<N> (Q2)" $BeforeState.dosSymlinks $AfterState.dosSymlinks)
    )
    $lines.AddRange(
        [string[]](Format-DiffSection "ComDB bitmap (Q4)" $BeforeState.comDb $AfterState.comDb)
    )
    $lines.AddRange(
        [string[]](Format-DiffSection "GCOM\COMPORT PDO(s) (PortName = Q1/Q3 trigger)" $BeforeState.gcomPdoInstances $AfterState.gcomPdoInstances)
    )
    $lines.AddRange(
        [string[]](Format-DiffSection "driver-side listPorts()" $BeforeState.driverListPorts $AfterState.driverListPorts)
    )

    # setupapi.dev.log: only show the NEW bytes.
    $lines.Add("## setupapi.dev.log delta (Q3)") | Out-Null
    $lines.Add("") | Out-Null
    $lines.Add("Before length: $($BeforeState.setupApiLog.length)") | Out-Null
    $lines.Add("After  length: $($AfterState.setupApiLog.length)") | Out-Null
    $lines.Add("") | Out-Null
    $lines.Add("--- new bytes since before-snapshot ---") | Out-Null
    $lines.Add($AfterState.setupApiLog.tail) | Out-Null
    $lines.Add("--- end ---") | Out-Null
    $lines.Add("") | Out-Null

    return $lines.ToArray()
}

# -- Preflight --------------------------------------------------

Write-Host "Preflight:" -ForegroundColor Yellow

$avail = Invoke-Helper -HelperArgs @("available")
if (-not $avail.available) {
    Write-Error "Driver not reachable. Install with: bun run install:driver"
    Stop-Transcript | Out-Null
    exit 2
}
Write-Host "  driver available (version: $($avail.version))" -ForegroundColor Green

# Verify neither the starting nor a plausible rename target is already live.
$existing = Invoke-Helper -HelperArgs @("list")
foreach ($p in $existing) {
    if ($p.portNumber -eq $ComNumber) {
        Write-Error "A GhostCOM port already exists at COM$ComNumber. Run check-zombies.ts --clean first."
        Stop-Transcript | Out-Null
        exit 2
    }
}
Write-Host "  no existing GhostCOM port at COM$ComNumber" -ForegroundColor Green

# Show the caller what ComDB currently claims -- they need this to pick
# a safe rename target before the interactive step.
$comDbNow = Get-ComDbClaimedNumbers
Write-Host ""
Write-Host "  ComDB currently claims: $($comDbNow.claimed -join ', ')" -ForegroundColor Gray

# -- Step 1. Create the port ------------------------------------

Write-Host ""
Write-Host "Step 1. Creating COM$ComNumber..." -ForegroundColor Yellow

$created = Invoke-Helper -HelperArgs @("create", "$ComNumber")
Write-Host "  created: portNumber=$($created.portNumber), companionIndex=$($created.companionIndex)" -ForegroundColor Green

$InternalId = [int]$created.companionIndex   # current driver forces this == portNumber

# Remember setupapi log length so the "after" snapshot only captures
# bytes written during the rename.
$setupApiStart = if (Test-Path $SetupApiLogPath) { (Get-Item $SetupApiLogPath).Length } else { 0 }

$experimentStart = Get-Date

try {
    # -- Step 1b. Wait for PnP to finish enumerating the PDO --------
    #
    # The create IOCTL returns as soon as WDF's PDO is live, but msports
    # and the Ports class installer run asynchronously afterwards. If we
    # snapshot "before" state before PortName has been written, we'll
    # prompt the operator to rename a device that isn't in Device Manager
    # yet -- exactly the failure mode that motivated this check.

    Write-Host ""
    Write-Host "Step 1b. Waiting for PnP to finish enumerating the PDO..." -ForegroundColor Yellow
    $ready = Wait-PortReady -InternalId $InternalId -TimeoutSec 20
    if (-not $ready.ready) {
        Write-Host ""
        Write-Host "  PDO NOT READY after $($ready.waitedSec)s." -ForegroundColor Red
        Write-Host "    Match pattern     : $($ready.matchPattern)"
        Write-Host "    InstanceId found  : $($ready.instanceId)"
        Write-Host "    Devnode exists    : $($ready.pdoFound)"
        Write-Host "    Present           : $($ready.present)"
        Write-Host "    PnP status        : $($ready.status)"
        Write-Host "    PnP problem       : $($ready.problem)"
        Write-Host "    FriendlyName      : $($ready.friendly)"
        Write-Host "    PortName          : $($ready.portName)"
        Write-Host ""
        if ($ready.pdoFound -and $ready.portName -and $ready.status -ne "OK") {
            Write-Host "  NOTE: the devnode exists and PortName was written, but the" -ForegroundColor Yellow
            Write-Host "  device did not START (status '$($ready.status)', problem" -ForegroundColor Yellow
            Write-Host "  '$($ready.problem)'). It shows in Device Manager with a warning" -ForegroundColor Yellow
            Write-Host "  icon and no Port Settings tab, so there is nothing to rename." -ForegroundColor Yellow
            Write-Host "  This is exactly what the 2026-04-22 run hit." -ForegroundColor Yellow
            Write-Host ""
        }
        Write-Host "  The driver's create IOCTL succeeded, but PnP never finished"
        Write-Host "  promoting GCOM\COMPORT\$InternalId to a Device Manager-visible"
        Write-Host "  state. Without PortName there is nothing to rename, so the"
        Write-Host "  experiment aborts before prompting you." -ForegroundColor Yellow
        Write-Host ""
        Write-Host "  Likely causes:"
        Write-Host "    - PDO landed under 'Other devices' (driver mismatch or bad HWID)."
        Write-Host "      Check Device Manager -> View -> Show hidden devices."
        Write-Host "    - Ports class installer (msports.dll) not responding."
        Write-Host "    - An earlier zombie blocked this enumeration. Run:"
        Write-Host "        bun run scripts/check-zombies.ts --clean"
        Write-Host "      and then:"
        Write-Host "        bun run uninstall:driver; bun run install:driver"
        Write-Host ""
        Write-Host "  Also useful:"
        Write-Host "    Get-PnpDevice | Where InstanceId -like 'GCOM\*'"
        Write-Host "    pnputil /enum-devices /connected"
        throw "PDO enumeration did not complete; experiment aborted."
    }
    # The PnP-composed InstanceId resolved here is the stable handle for
    # this devnode. The rename changes PortName, NOT the InstanceId, so
    # holding onto it lets the AFTER snapshot find the same device
    # unambiguously instead of guessing from a number that just moved.
    $PdoInstanceId = $ready.instanceId

    Write-Host "  PDO is live after $($ready.waitedSec)s." -ForegroundColor Green
    Write-Host "    InstanceId   : $PdoInstanceId"
    Write-Host "    FriendlyName : $($ready.friendly)"
    Write-Host "    PortName     : $($ready.portName)"
    Write-Host "    Status       : $($ready.status)"
    # -- Step 2. Capture BEFORE state ---------------------------

    Write-Host ""
    Write-Host "Step 2. Capturing BEFORE state..." -ForegroundColor Yellow
    $before = Capture-State -Label "before" -SetupApiStart $setupApiStart
    Write-StateJson -Name "before" -State $before | Out-Null

    # -- Step 3. User performs the rename -----------------------

    Write-Host ""
    Write-Host "Step 3. Rename COM$ComNumber in Device Manager." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "  1. Open Device Manager  (devmgmt.msc)"
    Write-Host "  2. Expand 'Ports (COM & LPT)'"
    Write-Host "  3. Right-click 'GhostCOM Virtual Serial Port (COM$ComNumber)' -> Properties"
    Write-Host "  4. Port Settings tab -> Advanced..."
    Write-Host "  5. Change 'COM Port Number' -> pick a number NOT in the ComDB list above,"
    Write-Host "     and not in any 'in use' entry the dropdown shows"
    Write-Host "  6. OK, OK"
    Write-Host ""
    Write-Host "  While you're there, for Q4: also try picking a number the"
    Write-Host "  dropdown marks 'in use' by another driver, and note what"
    Write-Host "  msports does (refuses in UI / warns / allows)." -ForegroundColor Gray
    Write-Host ""
    Read-Host "Press Enter AFTER you have clicked OK and the Advanced dialog has closed"

    # -- Step 4. Capture AFTER state ----------------------------

    Write-Host ""
    Write-Host "Step 4. Capturing AFTER state..." -ForegroundColor Yellow
    $after = Capture-State -Label "after" -SetupApiStart $setupApiStart
    Write-StateJson -Name "after" -State $after | Out-Null

    # Pull post-rename PnP events.
    $pnpEvents = Get-PnpEventsSince -Since $experimentStart
    $pnpEventsPath = Join-Path $runDir "pnp-events.json"
    ($pnpEvents | ConvertTo-Json -Depth 10) | Set-Content -Path $pnpEventsPath -Encoding UTF8
    Write-Host "  wrote $pnpEventsPath (PnP events since experiment start: $($pnpEvents.Count))"

    # -- Step 5. Diff -------------------------------------------

    Write-Host ""
    Write-Host "Step 5. Diffing..." -ForegroundColor Yellow
    $diffLines = Format-FullDiff -BeforeState $before -AfterState $after
    $diffPath = Join-Path $runDir "diff.txt"
    Set-Content -Path $diffPath -Value $diffLines -Encoding UTF8
    Write-Host "  wrote $diffPath"

    # -- Step 6. Headline summary -------------------------------

    # Did PortName change? That's the canonical signal. Match on the exact
    # InstanceId resolved in Step 1b -- the rename moves PortName, not the
    # devnode name, and stale same-numbered phantoms from earlier driver
    # generations would otherwise be picked up instead.
    $beforePdo = $before.gcomPdoInstances | Where-Object { $_.instanceId -eq $PdoInstanceId } | Select-Object -First 1
    $afterPdo  = $after.gcomPdoInstances  | Where-Object { $_.instanceId -eq $PdoInstanceId } | Select-Object -First 1
    $beforePortName = $beforePdo.devParams.PortName
    $afterPortName  = $afterPdo.devParams.PortName

    # SERIALCOMM: did our entry get rewritten or a new entry appear?
    $ourSerialKey = "\Device\GCOMSerial$InternalId"
    $beforeSerialVal = $before.serialComm[$ourSerialKey]
    $afterSerialVal  = $after.serialComm[$ourSerialKey]

    # DosDevices namespace: what does COM<before> / COM<after> now resolve to?
    $newNumber = $null
    if ($afterPortName -match '^COM(\d+)$') { $newNumber = [int]$Matches[1] }

    Write-Host ""
    Write-Host "========== HEADLINE ==========" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "InternalId used       : $InternalId"
    Write-Host "PDO InstanceId        : $PdoInstanceId"
    Write-Host "PortName before       : $beforePortName"
    Write-Host "PortName after        : $afterPortName"
    if ($newNumber) {
        Write-Host "Detected new number   : COM$newNumber"
    }
    Write-Host ""
    Write-Host "Q1  Did msports rewrite our SERIALCOMM entry?" -ForegroundColor Yellow
    Write-Host "    SERIALCOMM['$ourSerialKey'] before: $beforeSerialVal"
    Write-Host "    SERIALCOMM['$ourSerialKey'] after : $afterSerialVal"
    if ($afterSerialVal -ne $beforeSerialVal) {
        Write-Host "    -> CHANGED. Plan prediction (msports does NOT rewrite) was WRONG." -ForegroundColor Red
    } else {
        Write-Host "    -> unchanged. Plan prediction (we must rewrite ourselves) stands." -ForegroundColor Green
    }
    Write-Host ""
    Write-Host "Q2  Did \DosDevices\COM<new> get created for our device?" -ForegroundColor Yellow
    if ($newNumber) {
        $beforeNew = $before.dosSymlinks["COM$newNumber"]
        $afterNew  = $after.dosSymlinks["COM$newNumber"]
        Write-Host "    \GLOBAL??\COM$newNumber before: $($beforeNew -join '; ')"
        Write-Host "    \GLOBAL??\COM$newNumber after : $($afterNew -join '; ')"
        if ($null -eq $beforeNew -and $null -ne $afterNew) {
            Write-Host "    -> CREATED. Target: $($afterNew -join '; ')" -ForegroundColor Red
            Write-Host "       If it points at our \Device\GCOMSerial$InternalId, msports claimed"
            Write-Host "       the rename responsibility. If it points elsewhere, something else did."
        } else {
            Write-Host "    -> NOT created (at least not by msports). Plan prediction stands." -ForegroundColor Green
        }
        $beforeOld = $before.dosSymlinks["COM$ComNumber"]
        $afterOld  = $after.dosSymlinks["COM$ComNumber"]
        Write-Host "    \GLOBAL??\COM$ComNumber before: $($beforeOld -join '; ')"
        Write-Host "    \GLOBAL??\COM$ComNumber after : $($afterOld -join '; ')"
        if ($null -eq $afterOld -and $null -ne $beforeOld) {
            Write-Host "    -> old symlink DELETED (likely by msports)." -ForegroundColor Red
        }
    } else {
        Write-Host "    (could not parse new COM number from PortName; inspect diff.txt)" -ForegroundColor Gray
    }
    Write-Host ""
    Write-Host "Q3  PnP events fired during rename: $($pnpEvents.Count)" -ForegroundColor Yellow
    Write-Host "    (see pnp-events.json and the setupapi.dev.log delta in diff.txt)"
    Write-Host ""
    Write-Host "Q4  If you tried a rename-to-claimed-number, check your shell scrollback"
    Write-Host "    for the msports UI response -- that's the answer."
    Write-Host ""
    Write-Host "Artifacts: $runDir" -ForegroundColor Cyan
    Write-Host "  - before.json / after.json : raw snapshots"
    Write-Host "  - diff.txt                 : section-by-section diff"
    Write-Host "  - pnp-events.json          : Kernel-PnP + UserPnp events since start"
    Write-Host "  - log.txt                  : this transcript"
    Write-Host ""

} finally {
    # -- Step 7. Cleanup ----------------------------------------

    if ($KeepPort) {
        Write-Host "Keeping port COM$ComNumber (InternalId $InternalId) alive (-KeepPort)." -ForegroundColor Yellow
        Write-Host "Destroy later with:"
        Write-Host "  bun run scripts/experiment-rename-helper.ts destroy $InternalId"
    } else {
        Write-Host "Destroying port (companionIndex=$InternalId)..." -ForegroundColor Yellow
        try {
            Invoke-Helper -HelperArgs @("destroy", "$InternalId") | Out-Null
            Write-Host "  destroyed." -ForegroundColor Green
        } catch {
            $msg = "$_"
            # 0x80070490 == HRESULT_FROM_WIN32(ERROR_NOT_FOUND). The port
            # was already gone (most often because an earlier abort or a
            # PnP-side teardown collapsed it before we got to cleanup).
            # Not a real failure -- surface it as a note, not an error.
            if ($msg -match '0x80070490' -or $msg -match 'Element not found') {
                Write-Host "  already gone (driver table has no companionIndex=$InternalId)." -ForegroundColor Yellow
                Write-Host "  No cleanup needed."
            } else {
                Write-Host "  destroy failed: $_" -ForegroundColor Red
                Write-Host "  Clean up manually with:"
                Write-Host "    bun run scripts/check-zombies.ts --clean"
            }
        }
    }

    Stop-Transcript | Out-Null
}
