#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Find, explain, and clean up leaked GhostCOM state.

.DESCRIPTION
    You should never need this script.

    Creating a port and destroying it should leave nothing behind. Every
    finding this script reports is therefore evidence of a bug -- either
    in the driver's lifecycle, in a binding's shutdown path, or in the
    install/uninstall tooling. The one legitimate exception is `-Uninstall`,
    where leftovers are expected because the driver is going away.

    So this script diagnoses before it deletes. It classifies each piece
    of leaked state, attaches the evidence that explains WHEN and likely
    WHY it leaked, and writes a report you can attach to a bug report.
    Nothing is ever uploaded anywhere -- the report is a local file.

    Six layers of state are checked:

      1. Live ports in the driver's port table (delegated to
         check-zombies.ts, which needs bun; skipped if unavailable).
      2. Phantom PnP devnodes  -- GCOM\COMPORT\* that are not present.
      3. Orphaned ComDB claims -- a COM number reserved in the COM Name
         Arbiter with no devnode anywhere that owns it.
      4. Stale SERIALCOMM entries -- \Device\GCOMSerial<N>.
      5. Stale NT object-namespace symlinks -- COM<N> / GCOM<N>.
      6. A zombie GhostCOM service (delete-pending / disabled).

    Layer 3 is the one that actually hurts. ComDB is a 256-bit map of
    claimed COM numbers, and a phantom devnode keeps its claim held.
    Every crashed test run permanently burns a number until cleaned, and
    once the namespace fills, msports has nothing left to assign.

.PARAMETER Report
    Scan and write the report, change nothing. Implies no prompting.

.PARAMETER Reason
    Free-text description of what you were doing when the leak happened.
    Recorded in the report. If omitted (and not -Report / -Uninstall /
    -Force) the script asks interactively -- this is the single most
    useful field for diagnosing why cleanup was needed at all.

.PARAMETER Uninstall
    Treat this run as part of driver uninstall. Leftovers are expected,
    so findings are not flagged as bugs and no reason is requested.

.PARAMETER ReleaseOrphanComDb
    Also release ComDB claims that have no devnode (layer 3). Opt-in,
    because a claim with no owning devnode cannot be attributed to
    GhostCOM with certainty -- see the warning printed at scan time.

.PARAMETER IncludeLivePorts
    Also destroy ports whose companion handle is still OPEN. Off by
    default: an open companion means a process is actively using that
    port and destroying it will break that process.

.PARAMETER Force
    Skip the confirmation prompt. For CI and scripted teardown.

.PARAMETER ReportDir
    Where to write the report. Default: <repo>\diagnostics.

.EXAMPLE
    .\scripts\clean-ghostcom.ps1 -Report
    # Scan and explain. Changes nothing. Start here.

.EXAMPLE
    .\scripts\clean-ghostcom.ps1 -Reason "killed the test runner with Ctrl-C"
    # Clean layers 1,2,4,5,6 and record why it was needed.

.EXAMPLE
    .\scripts\clean-ghostcom.ps1 -ReleaseOrphanComDb -Force
    # Full clean including dangling COM-number reservations, no prompts.
#>

# PositionalBinding=$false on purpose. Every parameter here must be named.
# With the default positional binding, a -Reason value that arrives split on
# whitespace (a quoting bug anywhere up the chain) silently binds its second
# word to -ReportDir, and the report lands in a junk directory instead of
# failing. Named-only turns that into an error.
[CmdletBinding(PositionalBinding = $false)]
param(
    [switch]$Report,
    [string]$Reason,
    [switch]$Uninstall,
    [switch]$ReleaseOrphanComDb,
    [switch]$IncludeLivePorts,
    [switch]$Force,
    [string]$ReportDir
)

$ErrorActionPreference = "Stop"

$projectRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$issueUrl = "https://github.com/cinderblock/ghostcom/issues/new"

if (-not $ReportDir) { $ReportDir = Join-Path $projectRoot "diagnostics" }
$runStamp = Get-Date -Format "yyyyMMdd-HHmmss"
$runDir = Join-Path $ReportDir "ghostcom-cleanup-$runStamp"

# -- Native helpers ---------------------------------------------
#
# ComDB* live in msports.dll and are the documented way to manipulate the
# COM Name Arbiter. Poking the ComDB registry bitmap directly would work
# too, but msports owns that format -- going through the API means we
# cannot corrupt it by mis-packing a bit.
#
# RegQueryInfoKeyW is here for one reason: a registry key's last-write
# time tells us WHEN a devnode leaked. That timestamp is the strongest
# forensic signal in the whole report, and .NET's RegistryKey does not
# expose it.

$nativeSource = @'
using System;
using System.Runtime.InteropServices;

public static class GcomNative {
    [DllImport("msports.dll", SetLastError = true)]
    public static extern int ComDBOpen(out IntPtr Handle);

    [DllImport("msports.dll", SetLastError = true)]
    public static extern int ComDBClose(IntPtr Handle);

    [DllImport("msports.dll", SetLastError = true)]
    public static extern int ComDBReleasePort(IntPtr Handle, uint ComNumber);

    [DllImport("msports.dll", SetLastError = true)]
    public static extern int ComDBClaimPort(
        IntPtr Handle, uint ComNumber, bool ForceClaim, out bool Forced);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint QueryDosDeviceW(
        string lpDeviceName, [Out] char[] lpTargetPath, uint ucchMax);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern int RegOpenKeyExW(
        IntPtr hKey, string subKey, int options, int samDesired, out IntPtr phkResult);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern int RegCloseKey(IntPtr hKey);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern int RegQueryInfoKeyW(
        IntPtr hKey, IntPtr lpClass, IntPtr lpcchClass, IntPtr lpReserved,
        IntPtr lpcSubKeys, IntPtr lpcbMaxSubKeyLen, IntPtr lpcbMaxClassLen,
        IntPtr lpcValues, IntPtr lpcbMaxValueNameLen, IntPtr lpcbMaxValueLen,
        IntPtr lpcbSecurityDescriptor, out long lpftLastWriteTime);

    private static readonly IntPtr HKLM = new IntPtr(unchecked((int)0x80000002));
    private const int KEY_READ = 0x20019;

    /// Last-write time of HKLM\<subKey>, or null if the key cannot be read.
    public static object KeyLastWrite(string subKey) {
        IntPtr h;
        if (RegOpenKeyExW(HKLM, subKey, 0, KEY_READ, out h) != 0) return null;
        try {
            long ft;
            int rc = RegQueryInfoKeyW(h, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero,
                IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero,
                IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out ft);
            if (rc != 0) return null;
            return DateTime.FromFileTime(ft);
        } finally {
            RegCloseKey(h);
        }
    }

    /// MULTI_SZ target(s) of \GLOBAL??\<name>, or null if not found.
    ///
    /// A char[] buffer is required rather than StringBuilder: MULTI_SZ
    /// carries embedded nulls, and the marshaller would truncate a
    /// StringBuilder at the first one while the return value still
    /// counts the whole buffer.
    public static string[] ResolveDosDevice(string name) {
        char[] buf = new char[4096];
        uint n = QueryDosDeviceW(name, buf, (uint)buf.Length);
        if (n == 0) {
            if (Marshal.GetLastWin32Error() == 2) return null;  // ERROR_FILE_NOT_FOUND
            return null;
        }
        int len = (int)n;
        if (len > buf.Length) len = buf.Length;
        var list = new System.Collections.Generic.List<string>();
        foreach (var p in new string(buf, 0, len).Split('\0'))
            if (!string.IsNullOrEmpty(p)) list.Add(p);
        return list.ToArray();
    }
}
'@

Add-Type -TypeDefinition $nativeSource -Language CSharp -ErrorAction Stop

# -- Finding model ----------------------------------------------

$script:Findings = New-Object System.Collections.Generic.List[object]

function Add-Finding {
    param(
        [string]$Layer,          # short machine-ish tag
        [string]$Identity,       # what it is
        [string]$ProbableCause,  # why we think it leaked
        [string]$Severity,       # Critical | Warning | Info
        [hashtable]$Evidence,
        [scriptblock]$Remove,    # $null when this script won't clean it
        [string]$KnownIssue      # set when the cause is already tracked
    )
    $script:Findings.Add([pscustomobject]@{
        Layer         = $Layer
        Identity      = $Identity
        ProbableCause = $ProbableCause
        Severity      = $Severity
        Evidence      = $Evidence
        Remove        = $Remove
        KnownIssue    = $KnownIssue
        Removed       = $false
        RemoveError   = $null
    })
}

# -- Scanners ---------------------------------------------------

function Get-ComDbClaims {
    $key = "HKLM:\SYSTEM\CurrentControlSet\Control\COM Name Arbiter"
    if (-not (Test-Path $key)) { return @() }
    $val = (Get-ItemProperty -Path $key -Name ComDB -ErrorAction SilentlyContinue).ComDB
    if (-not $val) { return @() }
    $claimed = @()
    for ($i = 0; $i -lt $val.Length; $i++) {
        for ($b = 0; $b -lt 8; $b++) {
            if (($val[$i] -band (1 -shl $b)) -ne 0) { $claimed += ($i * 8 + $b + 1) }
        }
    }
    return $claimed
}

function Get-AllPortNameOwners {
    # Every devnode on the system that owns a COM number, present or not.
    #
    # Non-present devnodes are deliberately included: an unplugged USB
    # serial adapter keeps its devnode and its ComDB claim, and treating
    # that claim as orphaned would hand its number to something else the
    # moment the user plugs the adapter back in.
    $out = @()
    $enumRoot = "HKLM:\SYSTEM\CurrentControlSet\Enum"
    foreach ($enumerator in Get-ChildItem $enumRoot -ErrorAction SilentlyContinue) {
        foreach ($devId in Get-ChildItem $enumerator.PSPath -ErrorAction SilentlyContinue) {
            foreach ($inst in Get-ChildItem $devId.PSPath -ErrorAction SilentlyContinue) {
                $dp = Join-Path $inst.PSPath "Device Parameters"
                if (-not (Test-Path $dp)) { continue }
                $pn = (Get-ItemProperty $dp -Name PortName -ErrorAction SilentlyContinue).PortName
                if (-not $pn) { continue }
                if ($pn -notmatch '^COM(\d+)$') { continue }
                $out += [pscustomobject]@{
                    Number     = [int]$Matches[1]
                    InstanceId = ($inst.PSPath -replace '.*\\Enum\\', '')
                }
            }
        }
    }
    return $out
}

function Scan-LivePorts {
    # Delegated to check-zombies.ts because listing the driver's port
    # table needs the control IOCTL, which lives in the native addon.
    # Absent bun (a published-package user, say), this layer is reported
    # as unchecked rather than silently passing.
    $helper = Join-Path $projectRoot "scripts\check-zombies.ts"
    if (-not (Test-Path $helper)) { return "unavailable: check-zombies.ts not found" }
    $bun = Get-Command bun -ErrorAction SilentlyContinue
    if (-not $bun) { return "unavailable: bun not on PATH" }

    Push-Location $projectRoot
    try {
        $raw = & bun run $helper --json 2>&1
    } catch {
        Pop-Location
        return "unavailable: $_"
    }
    Pop-Location

    # check-zombies.ts --json pretty-prints, so the payload spans many
    # lines. Slice from the first '{' to the last '}' rather than trying
    # to pick a single line out, and tolerate leading bun/loader noise.
    $text = ($raw | Out-String)
    $start = $text.IndexOf('{')
    $end = $text.LastIndexOf('}')
    if ($start -lt 0 -or $end -le $start) { return "unavailable: no JSON from check-zombies.ts" }

    try {
        $parsed = $text.Substring($start, $end - $start + 1) | ConvertFrom-Json
    } catch {
        return "unavailable: could not parse check-zombies.ts output: $_"
    }
    if (-not $parsed.ok) { return "unavailable: $($parsed.error)" }

    foreach ($p in $parsed.ports) {
        $isZombie = -not $p.companionSideOpen
        if ($isZombie) {
            $cause = "The process that created COM$($p.portNumber) exited without calling destroy(). " +
                     "The driver destroys port pairs only on IOCTL_GCOM_DESTROY_PORT, never on " +
                     "last-handle-close, so the pair outlives its owner. See ISSUES.md, " +
                     "'Port pair leaks on abnormal process exit'."
            $sev = "Critical"
        } elseif (-not $IncludeLivePorts) {
            $cause = "Companion handle is OPEN -- a process is using this port. Not a leak. " +
                     "Left alone; pass -IncludeLivePorts to destroy it anyway."
            $sev = "Info"
        } else {
            $cause = "Companion handle is open, but -IncludeLivePorts was given."
            $sev = "Warning"
        }

        $shouldRemove = $isZombie -or $IncludeLivePorts
        $idx = $p.companionIndex
        $remove = $null
        if ($shouldRemove) {
            $remove = {
                Push-Location $projectRoot
                try { & bun run (Join-Path $projectRoot "scripts\experiment-rename-helper.ts") destroy $idx | Out-Null }
                finally { Pop-Location }
            }.GetNewClosure()
        }

        Add-Finding -Layer "LivePort" -Identity "COM$($p.portNumber) (companion=$idx)" `
            -ProbableCause $cause -Severity $sev -Remove $remove -Evidence @{
                portNumber        = $p.portNumber
                companionIndex    = $idx
                comSideOpen       = $p.comSideOpen
                companionSideOpen = $p.companionSideOpen
                zombie            = $isZombie
            }
    }
    return "ok ($($parsed.ports.Count) port(s) in table)"
}

function Scan-PhantomDevnodes {
    $devs = Get-PnpDevice -ErrorAction SilentlyContinue |
        Where-Object { $_.InstanceId -like 'GCOM\COMPORT\*' -and -not $_.Present }
    foreach ($d in $devs) {
        $sub = "SYSTEM\CurrentControlSet\Enum\$($d.InstanceId)"
        $when = [GcomNative]::KeyLastWrite($sub)
        $portName = $null
        $dp = "HKLM:\$sub\Device Parameters"
        if (Test-Path $dp) {
            $portName = (Get-ItemProperty $dp -Name PortName -ErrorAction SilentlyContinue).PortName
        }
        # Deliberately generic: this string is shown once per layer, so
        # naming a specific port here would misdescribe the others.
        #
        # Measured, not guessed: a single clean create/destroy round-trip
        # with no crash anywhere leaves exactly one of these behind, and
        # the ComDB claim with it. So this finding is currently EXPECTED
        # after any use of the driver -- it is a standing bug, not a sign
        # that this particular machine did something unusual.
        $cause = "Destroying a port does not remove its PnP devnode. The driver's destroy " +
                 "path cleans up its own artifacts (the SERIALCOMM entry and the " +
                 "\DosDevices symlink both go away correctly) but never asks PnP to remove " +
                 "the child devnode, so it lingers as a non-present device -- still holding " +
                 "that port's ComDB reservation. Devnodes are reused when the same port " +
                 "number is recreated, so this does not grow without bound, but it does " +
                 "burn one COM number per distinct number ever used, permanently, until " +
                 "cleaned. Reproduces on a clean create/destroy with no crash involved."
        $iid = $d.InstanceId
        Add-Finding -Layer "PhantomDevnode" -Identity $iid `
            -ProbableCause $cause -Severity "Warning" `
            -KnownIssue "ISSUES.md: 'Destroying a port leaves its PnP devnode and ComDB claim behind'" `
            -Evidence @{
                instanceId   = $iid
                portName     = $portName
                friendlyName = $d.FriendlyName
                status       = "$($d.Status)"
                leakedAt     = $(if ($when) { ([datetime]$when).ToString("o") } else { $null })
            } -Remove {
                pnputil /remove-device $iid 2>&1 | Out-Null
                if ($LASTEXITCODE -ne 0) { throw "pnputil /remove-device exited $LASTEXITCODE" }
            }.GetNewClosure()
    }
}

function Scan-OrphanComDb {
    param($Claims, $Owners)
    $ownedNumbers = @($Owners | ForEach-Object { $_.Number })
    foreach ($n in $Claims) {
        if ($ownedNumbers -contains $n) { continue }
        $cause = "COM$n is reserved in the COM Name Arbiter but NO devnode on this " +
                 "machine claims it -- not even a non-present one. The reservation " +
                 "outlived whatever held it, most likely a devnode deleted without the " +
                 "Ports class installer running its removal path (e.g. the driver " +
                 "package was removed while ports still existed). The number is " +
                 "unusable until released."
        $sev = "Warning"
        $remove = $null
        if ($ReleaseOrphanComDb) {
            $num = $n
            $remove = {
                $h = [IntPtr]::Zero
                $rc = [GcomNative]::ComDBOpen([ref]$h)
                if ($rc -ne 0) { throw "ComDBOpen failed: $rc" }
                try {
                    $rc = [GcomNative]::ComDBReleasePort($h, [uint32]$num)
                    if ($rc -ne 0) { throw "ComDBReleasePort($num) failed: $rc" }
                } finally { [void][GcomNative]::ComDBClose($h) }
            }.GetNewClosure()
        }
        Add-Finding -Layer "OrphanComDbClaim" -Identity "COM$n" `
            -ProbableCause $cause -Severity $sev -Remove $remove -Evidence @{
                comNumber      = $n
                hasAnyDevnode  = $false
                willRelease    = [bool]$ReleaseOrphanComDb
            }
    }
}

function Scan-StaleSerialComm {
    param($LivePortNumbers)
    $key = "HKLM:\HARDWARE\DEVICEMAP\SERIALCOMM"
    if (-not (Test-Path $key)) { return }
    $props = Get-ItemProperty -Path $key
    foreach ($p in $props.PSObject.Properties) {
        if ($p.Name -like "PS*") { continue }
        if ($p.Name -notmatch '^\\Device\\GCOMSerial(\d+)$') { continue }
        $n = [int]$Matches[1]
        if ($LivePortNumbers -contains $n) { continue }
        $name = $p.Name
        $cause = "SERIALCOMM still advertises $name = '$($p.Value)' but the driver has no " +
                 "such port. The driver writes this entry at port creation and deletes it " +
                 "at destroy, so a survivor means the destroy path did not run -- a driver " +
                 "crash, an abrupt unload, or a bugcheck. .NET's " +
                 "SerialPort.GetPortNames() reads this key, so the stale name is visible " +
                 "to every app on the machine."
        Add-Finding -Layer "StaleSerialComm" -Identity "$name = $($p.Value)" `
            -ProbableCause $cause -Severity "Critical" -Evidence @{
                valueName = $name
                value     = $p.Value
                comNumber = $n
            } -Remove {
                Remove-ItemProperty -Path "HKLM:\HARDWARE\DEVICEMAP\SERIALCOMM" -Name $name -Force
            }.GetNewClosure()
    }
}

function Scan-StaleSymlinks {
    param($LivePortNumbers)
    # Only names that resolve to one of OUR device objects are considered.
    # Scanning by number alone would flag unrelated COM ports.
    for ($i = 1; $i -le 256; $i++) {
        foreach ($prefix in @("COM", "GCOM")) {
            $name = "$prefix$i"
            $targets = [GcomNative]::ResolveDosDevice($name)
            if ($null -eq $targets) { continue }
            $ours = $targets | Where-Object { $_ -like '\Device\GCOMSerial*' -or $_ -like '\Device\GCOMComp*' }
            if (-not $ours) { continue }
            if ($LivePortNumbers -contains $i) { continue }
            $cause = "The NT object-namespace symlink \GLOBAL??\$name still points at " +
                     "$($ours -join '; ') with no live port behind it. Opening \\.\$name " +
                     "will fail with a device error rather than 'not found', which is the " +
                     "confusing failure mode users report. Left by the same missing " +
                     "destroy path as the SERIALCOMM entry."
            Add-Finding -Layer "StaleSymlink" -Identity "\GLOBAL??\$name -> $($ours -join '; ')" `
                -ProbableCause $cause -Severity "Critical" -Evidence @{
                    name    = $name
                    targets = $targets
                } -Remove $null   # only the driver can drop its own symlink
        }
    }
}

function Scan-ZombieService {
    $qc = sc.exe qc GhostCOM 2>&1
    if ($LASTEXITCODE -ne 0) { return }
    $text = $qc -join "`n"
    if ($text -match 'START_TYPE\s*:\s*4\s+DISABLED' -or $text -match 'DELETE_PENDING') {
        $cause = "The GhostCOM service is disabled or marked delete-pending. This is the " +
                 "signature of `sc.exe delete` having been run on a PnP kernel driver: the " +
                 "service cannot be stopped (error 1052) so deletion never completes, and " +
                 "every subsequent install is blocked until reboot. Only a reboot clears it."
        Add-Finding -Layer "ZombieService" -Identity "GhostCOM service" `
            -ProbableCause $cause -Severity "Critical" -Evidence @{ scQc = $text } -Remove $null
    }
}

# -- Run the scan -----------------------------------------------

Write-Host "GhostCOM cleanup" -ForegroundColor Cyan
Write-Host "================" -ForegroundColor Cyan
Write-Host ""
Write-Host "Scanning..." -ForegroundColor Yellow

$livePortStatus = Scan-LivePorts
Write-Host "  live ports        : $livePortStatus"

$liveNumbers = @($script:Findings |
    Where-Object { $_.Layer -eq "LivePort" } |
    ForEach-Object { $_.Evidence.portNumber })

Scan-PhantomDevnodes
Write-Host "  phantom devnodes  : $(@($script:Findings | Where-Object { $_.Layer -eq 'PhantomDevnode' }).Count)"

$claims = Get-ComDbClaims
$owners = Get-AllPortNameOwners
Scan-OrphanComDb -Claims $claims -Owners $owners
Write-Host "  orphan ComDB      : $(@($script:Findings | Where-Object { $_.Layer -eq 'OrphanComDbClaim' }).Count)  (of $($claims.Count) claimed)"

Scan-StaleSerialComm -LivePortNumbers $liveNumbers
Write-Host "  stale SERIALCOMM  : $(@($script:Findings | Where-Object { $_.Layer -eq 'StaleSerialComm' }).Count)"

Scan-StaleSymlinks -LivePortNumbers $liveNumbers
Write-Host "  stale symlinks    : $(@($script:Findings | Where-Object { $_.Layer -eq 'StaleSymlink' }).Count)"

Scan-ZombieService
Write-Host "  zombie service    : $(@($script:Findings | Where-Object { $_.Layer -eq 'ZombieService' }).Count)"

$actionable = @($script:Findings | Where-Object { $_.Remove -ne $null })
$reportOnly = @($script:Findings | Where-Object { $_.Remove -eq $null })

Write-Host ""
if ($script:Findings.Count -eq 0) {
    Write-Host "Nothing leaked. This is the expected state." -ForegroundColor Green
    Write-Host ""
    exit 0
}

# -- Present findings -------------------------------------------

Write-Host "Findings" -ForegroundColor Cyan
Write-Host "--------" -ForegroundColor Cyan
foreach ($group in $script:Findings | Group-Object Layer) {
    Write-Host ""
    Write-Host "$($group.Name) ($($group.Count))" -ForegroundColor Yellow
    Write-Host "  Why: $($group.Group[0].ProbableCause)" -ForegroundColor Gray
    if ($group.Group[0].KnownIssue) {
        Write-Host "  Known: $($group.Group[0].KnownIssue)" -ForegroundColor DarkGray
    }
    foreach ($f in $group.Group) {
        $mark = "  - "
        $line = "$mark$($f.Identity)"
        if ($f.Evidence.leakedAt) { $line += "   (leaked $($f.Evidence.leakedAt))" }
        if ($null -eq $f.Remove) { $line += "   [not cleaned by this script]" }
        Write-Host $line
    }
}

if ($ReleaseOrphanComDb -and @($script:Findings | Where-Object { $_.Layer -eq 'OrphanComDbClaim' }).Count -gt 0) {
    Write-Host ""
    Write-Host "WARNING: -ReleaseOrphanComDb will free the COM numbers listed above." -ForegroundColor Red
    Write-Host "A reservation with no devnode cannot be proven to be GhostCOM's. It is" -ForegroundColor Red
    Write-Host "safe as far as this machine can tell -- nothing, present or unplugged," -ForegroundColor Red
    Write-Host "owns those numbers -- but review the list before continuing." -ForegroundColor Red
}

# -- Collect the reason -----------------------------------------
#
# The whole point: needing this script means something is broken. A
# report without the "what were you doing" line is much harder to act on.

$context = [ordered]@{
    reason           = $Reason
    isUninstall      = [bool]$Uninstall
    collectedAt      = (Get-Date).ToString("o")
    os               = "$([System.Environment]::OSVersion.VersionString)"
    machineGuidless  = $true          # no machine identifiers are collected
    driverService    = $null
    driverVersion    = $null
    testSigning      = $null
}

try { $context.driverService = ((sc.exe query GhostCOM 2>&1) -join "`n") } catch {}
try {
    $bcd = bcdedit /enum "{current}" 2>&1 | Out-String
    $context.testSigning = ($bcd -match 'testsigning\s+Yes')
} catch {}
try {
    $drv = Get-PnpDevice -ErrorAction SilentlyContinue |
        Where-Object { $_.InstanceId -like 'ROOT\SYSTEM\*' -and $_.FriendlyName -match 'GhostCOM' } |
        Select-Object -First 1
    if ($drv) { $context.driverVersion = (Get-PnpDeviceProperty -InstanceId $drv.InstanceId -KeyName 'DEVPKEY_Device_DriverVersion' -ErrorAction SilentlyContinue).Data }
} catch {}

if (-not $Report -and -not $Uninstall -and -not $Reason -and -not $Force) {
    Write-Host ""
    Write-Host "You should never need to run this. Every finding above is a bug." -ForegroundColor Yellow
    Write-Host "One line on what you were doing makes it fixable:" -ForegroundColor Yellow
    Write-Host "  (e.g. 'Ctrl-C during bun run test', 'VM reset', 'BSOD in signal test')" -ForegroundColor Gray
    $Reason = Read-Host "  What happened?"
    $context.reason = $Reason
}

# -- Write the report -------------------------------------------

New-Item -ItemType Directory -Path $runDir -Force | Out-Null

$reportObj = [ordered]@{
    schema           = "ghostcom-cleanup-report/1"
    context          = $context
    livePortScan     = $livePortStatus
    comDbClaimed     = $claims
    comDbOwners      = $owners
    findings         = @($script:Findings | ForEach-Object {
        [ordered]@{
            layer         = $_.Layer
            identity      = $_.Identity
            severity      = $_.Severity
            probableCause = $_.ProbableCause
            knownIssue    = $_.KnownIssue
            evidence      = $_.Evidence
            cleanable     = ($null -ne $_.Remove)
        }
    })
}

$reportJson = Join-Path $runDir "report.json"
$reportObj | ConvertTo-Json -Depth 10 | Set-Content -Path $reportJson -Encoding UTF8

# -- Confirm ----------------------------------------------------

if ($Report) {
    Write-Host ""
    Write-Host "Report only -- nothing was changed." -ForegroundColor Cyan
    Write-Host "  $reportJson"
    Write-Host ""
    Write-Host "Re-run without -Report to clean." -ForegroundColor Gray
    exit 0
}

if ($actionable.Count -eq 0) {
    Write-Host ""
    Write-Host "Nothing this script can clean automatically." -ForegroundColor Yellow
    foreach ($f in $reportOnly) { Write-Host "  - $($f.Identity)" }
    Write-Host ""
    Write-Host "  $reportJson"
    exit 1
}

if (-not $Force) {
    Write-Host ""
    $answer = Read-Host "Clean $($actionable.Count) item(s)? [y/N]"
    if ($answer -notmatch '^[Yy]') {
        Write-Host "Aborted. Report kept at $reportJson" -ForegroundColor Yellow
        exit 1
    }
}

# -- Clean ------------------------------------------------------

Write-Host ""
Write-Host "Cleaning..." -ForegroundColor Yellow
foreach ($f in $actionable) {
    try {
        & $f.Remove
        $f.Removed = $true
        Write-Host "  removed  $($f.Identity)" -ForegroundColor Green
    } catch {
        $f.RemoveError = "$_"
        Write-Host "  FAILED   $($f.Identity)" -ForegroundColor Red
        Write-Host "           $_" -ForegroundColor Red
    }
}

# Removing a phantom devnode normally releases its ComDB claim as a side
# effect (the Ports class installer's removal path calls ComDBReleasePort).
# Re-read the arbiter so the report records what actually came free rather
# than assuming it worked.
$claimsAfter = Get-ComDbClaims

# ComDB is a flat 256-bit bitmap with no refcount, so a number claimed by
# BOTH a phantom and a real adapter loses its bit the moment the phantom
# goes. The adapter keeps working -- PortName is what names it -- but the
# arbiter now thinks the number is free and will hand it to the next
# device that asks, which is a duplicate COM port waiting to happen.
#
# Scan-OrphanComDb already refuses to release a claim any devnode owns,
# but that guard only covers the explicit -ReleaseOrphanComDb path. The
# phantom-removal path releases claims implicitly via pnputil and bypasses
# it entirely. So re-assert anything a surviving devnode still owns.
$reclaimed = @()
$reclaimFailed = @()
$ownersAfter = @(Get-AllPortNameOwners | Select-Object -ExpandProperty Number -Unique)
$toReclaim = @($ownersAfter | Where-Object { $claimsAfter -notcontains $_ } | Sort-Object)

if ($toReclaim.Count -gt 0) {
    Write-Host ""
    Write-Host "Re-claiming COM numbers still owned by a devnode..." -ForegroundColor Yellow
    $h = [IntPtr]::Zero
    $rc = [GcomNative]::ComDBOpen([ref]$h)
    if ($rc -ne 0) {
        Write-Host "  ComDBOpen failed ($rc) -- could not re-claim: $($toReclaim -join ', ')" -ForegroundColor Red
        $reclaimFailed = $toReclaim
    } else {
        try {
            foreach ($n in $toReclaim) {
                $forced = $false
                $rc = [GcomNative]::ComDBClaimPort($h, [uint32]$n, $false, [ref]$forced)
                if ($rc -eq 0) {
                    $reclaimed += $n
                    Write-Host "  reclaimed COM$n" -ForegroundColor Green
                } else {
                    $reclaimFailed += $n
                    Write-Host "  FAILED    COM$n (ComDBClaimPort rc=$rc)" -ForegroundColor Red
                }
            }
        } finally { [void][GcomNative]::ComDBClose($h) }
    }
    $claimsAfter = Get-ComDbClaims
}

# "Freed" must not count numbers we handed straight back, or the summary
# claims to have released a real adapter's reservation.
$freed = @($claims | Where-Object { $claimsAfter -notcontains $_ })

$reportObj["outcome"] = [ordered]@{
    attempted        = $actionable.Count
    removed          = @($actionable | Where-Object { $_.Removed }).Count
    failed           = @($actionable | Where-Object { -not $_.Removed }).Count
    comDbFreed       = $freed
    comDbReclaimed   = $reclaimed
    comDbReclaimFailed = $reclaimFailed
    comDbStillClaimed = $claimsAfter
    failures         = @($actionable | Where-Object { -not $_.Removed } | ForEach-Object {
        [ordered]@{ identity = $_.Identity; error = $_.RemoveError }
    })
}
$reportObj | ConvertTo-Json -Depth 10 | Set-Content -Path $reportJson -Encoding UTF8

# -- Summary ----------------------------------------------------

$removed = @($actionable | Where-Object { $_.Removed }).Count
$failed  = @($actionable | Where-Object { -not $_.Removed }).Count

Write-Host ""
Write-Host "Summary" -ForegroundColor Cyan
Write-Host "-------" -ForegroundColor Cyan
Write-Host "  removed          : $removed / $($actionable.Count)"
if ($failed -gt 0) { Write-Host "  failed           : $failed" -ForegroundColor Red }
Write-Host "  COM numbers freed: $(if ($freed.Count) { $freed -join ', ' } else { '(none)' })"
if ($reclaimed.Count -gt 0) {
    Write-Host "  re-claimed       : $($reclaimed -join ', ') (still owned by a devnode)" -ForegroundColor Green
}
if ($reclaimFailed.Count -gt 0) {
    Write-Host "  RECLAIM FAILED   : $($reclaimFailed -join ', ')" -ForegroundColor Red
    Write-Host "                     Real hardware owns these but the arbiter thinks" -ForegroundColor Red
    Write-Host "                     they are free. Expect duplicate COM ports." -ForegroundColor Red
}
if ($reportOnly.Count -gt 0) {
    Write-Host "  needs manual fix : $($reportOnly.Count) (see report)" -ForegroundColor Yellow
}
Write-Host ""
Write-Host "  report: $reportJson" -ForegroundColor Cyan

if (-not $Uninstall) {
    # Only push for a bug report on findings we cannot already explain.
    # Nagging about a known standing bug trains people to ignore the
    # message, which costs us the reports that would actually be new.
    $unexplained = @($script:Findings | Where-Object { -not $_.KnownIssue })
    Write-Host ""
    Write-Host "This script should never have been necessary." -ForegroundColor Yellow
    if ($unexplained.Count -eq 0) {
        Write-Host "Everything found is already tracked as a known bug -- no need to file." -ForegroundColor Gray
        foreach ($k in ($script:Findings | Select-Object -ExpandProperty KnownIssue -Unique)) {
            Write-Host "  $k" -ForegroundColor DarkGray
        }
    } else {
        Write-Host "$($unexplained.Count) finding(s) are NOT explained by a known bug." -ForegroundColor Yellow
        foreach ($f in ($unexplained | Group-Object Layer)) {
            Write-Host "  $($f.Name) x$($f.Count)" -ForegroundColor Yellow
        }
        Write-Host "Please file what you were doing, and attach the report above:" -ForegroundColor Yellow
        Write-Host "  $issueUrl" -ForegroundColor Cyan
    }
    Write-Host ""
    Write-Host "The report contains device IDs, COM numbers and driver state." -ForegroundColor Gray
    Write-Host "It is written locally and never uploaded. Read it before sharing." -ForegroundColor Gray
}
Write-Host ""

if ($failed -gt 0 -or $reclaimFailed.Count -gt 0) { exit 1 }
exit 0
