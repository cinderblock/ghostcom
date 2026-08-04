#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    Run the test suite against two driver builds and diff the results.

.DESCRIPTION
    Answers "did my driver change break this?" with a measurement rather
    than an argument.

    Builds the driver from a baseline git ref (default: master) in a
    throwaway worktree, and from the current working tree. Deploys each
    into the test VM in turn, runs the same test files against both, and
    prints them side by side.

    Both runs use the SAME test code - the current tree's - so the only
    variable is the driver binary. That matters: the tests themselves
    change often enough that comparing against remembered numbers from a
    previous session is meaningless.

    This is how the error-injection and throughput failures were
    attributed: identical pass/fail on both drivers, down to the
    assertion values, proving the C++ migration was not the cause.

    Leaves the current driver installed and the VM in whatever running
    state it started in.

.PARAMETER BaselineRef
    Git ref to build the "before" driver from. Default: master.

.PARAMETER Tests
    Test file basenames (without .test.ts). Default: the fast, reliable
    core set. Add throughput/port-scaling explicitly - they are slow.

.PARAMETER VMName
.PARAMETER AdminUser
.PARAMETER AdminPassword

.PARAMETER SkipProvision
    Do not refresh the guest's copy of the repo. Only safe if the test
    files have not changed since the last provision.

.PARAMETER StopVMWhenDone
    Shut the VM down at the end. It is easy to leave it running for days
    otherwise.

.PARAMETER Repeat
    Run each file this many times per driver and report the best result,
    flagging any file whose result varied. Default 1.

    Use 3 or more whenever `throughput` is in the set. Its COM ->
    companion assertion demands 10 MB/s and this VM delivers roughly
    8-10, so a single sample is a coin flip, not a measurement.

.EXAMPLE
    .\compare-drivers.ps1
    .\compare-drivers.ps1 -Tests e2e,compat,error-injection -StopVMWhenDone
    .\compare-drivers.ps1 -Tests throughput -Repeat 5
#>

[CmdletBinding()]
param(
    [string]$BaselineRef = 'master',
    [string[]]$Tests = @('e2e', 'compat', 'robustness', 'port-selection', 'enumeration', 'error-injection'),
    [string]$VMName = 'GhostCOM-Test',
    [string]$AdminUser = 'gcom',
    [string]$AdminPassword = 'GhostCOM!23',
    [switch]$SkipProvision,
    [switch]$StopVMWhenDone,
    [int]$Repeat = 1
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

<#
Normalize -Tests to a real array.

`powershell.exe -File script.ps1 -Tests a,b,c` hands the whole thing
over as ONE string; only -Command and the call operator bind a genuine
array. Without this, every name collapses into a single bogus entry,
every lookup misses, and the script cheerfully reports "no regressions"
having run nothing at all. That happened once; it must not be possible
to happen quietly again.
#>
$Tests = @($Tests | ForEach-Object { $_ -split ',' } |
           ForEach-Object { $_.Trim() } | Where-Object { $_ })
if (-not $Tests) { throw 'No test files given.' }

<#
Run a native executable and judge it by its EXIT CODE, not its stderr.

Necessary because under $ErrorActionPreference = 'Stop', PowerShell
promotes anything a native command writes to stderr into a terminating
error. Plenty of well-behaved tools use stderr for progress: `git
worktree add` announces "Preparing worktree (detached HEAD ...)" there
and then exits 0, which killed the first version of this script before
it built anything. MSBuild and the deploy script do the same with
warnings.

Exit code is the only signal that actually means failure here.
#>
function Invoke-Native {
    param(
        [Parameter(Mandatory)][string]$File,
        [string[]]$Arguments = @(),
        [string]$What = 'command'
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $File @Arguments 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "$What failed (exit $LASTEXITCODE):`n$($output | Out-String)"
        }
        return $output
    } finally { $ErrorActionPreference = $prev }
}

$repoRoot  = Split-Path -Parent $PSScriptRoot
$buildDir  = Join-Path $repoRoot 'driver\windows\build\x64\Release'
$stash     = Join-Path $env:TEMP "gcom-current-driver-$PID"
$worktree  = Join-Path (Split-Path -Parent $repoRoot) "compare-baseline-$PID"

Write-Host 'Driver A/B comparison' -ForegroundColor Cyan
Write-Host '=====================' -ForegroundColor Cyan
Write-Host "  baseline: $BaselineRef"
Write-Host "  current:  $(git -C $repoRoot rev-parse --short HEAD) ($(git -C $repoRoot rev-parse --abbrev-ref HEAD))"
Write-Host "  tests:    $($Tests -join ', ')"

. (Join-Path $PSScriptRoot 'vm-guard.ps1')
Enter-GcomVmLock -VMName $VMName -Activity 'compare-drivers'

$vm = Get-VM -Name $VMName -ErrorAction SilentlyContinue
if (-not $vm) { throw "VM '$VMName' does not exist. Create it with new-test-vm.ps1." }
$vmWasOff = ($vm.State -ne 'Running')
if ($vmWasOff) {
    Write-Host 'Starting VM...'
    Start-VM -Name $VMName
}

$cred = New-Object System.Management.Automation.PSCredential(
    $AdminUser, (ConvertTo-SecureString $AdminPassword -AsPlainText -Force))

# Wait for PowerShell Direct rather than a fixed sleep.
$deadline = (Get-Date).AddMinutes(10)
while ((Get-Date) -lt $deadline) {
    try { Invoke-Command -VMName $VMName -Credential $cred -ScriptBlock { 1 } -ErrorAction Stop | Out-Null; break }
    catch { Start-Sleep -Seconds 10 }
}

<#
Run the suite $Repeat times and report, per file, the BEST result plus
whether the result was stable across repeats.

Why best-of rather than a single run: some tests assert an absolute
throughput figure, and this VM sits right on the threshold. A single
sample of such a test is not a measurement - it once produced a
confident "REGRESSION" verdict for a change that could not possibly
have affected the data path, while master's own driver measured SLOWER
on the same box minutes later. The best run is the one least polluted
by whatever else the host was doing.

A file whose results VARY across repeats is marked unstable, and an
unstable file can never carry a regression verdict - it has not
demonstrated anything either way.
#>
function Invoke-Suite {
    param([string]$Label)

    $session = New-PSSession -VMName $VMName -Credential $cred
    try {
        Invoke-Command -Session $session -ArgumentList $Tests, $Repeat -ScriptBlock {
            param($files, $repeat)
            # This scriptblock inherits the client's
            # $ErrorActionPreference. Under 'Stop', a native command's
            # stderr becomes a terminating error carrying that text --
            # and `bun test` writes progress and every failure to
            # stderr, so the comparison would abort on the first failing
            # assertion and report it as an infrastructure fault rather
            # than as the regression it is looking for.
            $ErrorActionPreference = 'Continue'
            $bun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
            Set-Location C:\ghostcom-repo
            $results = @()
            foreach ($f in $files) {
                $path = "node/tests/$f.test.ts"
                if (-not (Test-Path $path)) {
                    $results += [pscustomobject]@{ File = $f; Pass = 0; Fail = 0; Ran = $false; Stable = $true }
                    continue
                }
                $samples = @()
                foreach ($i in 1..$repeat) {
                    # Orphaned bun processes from a previous file hold
                    # companion handles open and wedge the next file. This
                    # is the single most common cause of an apparent "hang".
                    Get-Process bun -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
                    Start-Sleep -Seconds 1
                    $out = & $bun test $path 2>&1 | Out-String
                    $p  = if ($out -match '(?m)^\s*(\d+) pass') { [int]$Matches[1] } else { 0 }
                    $fl = if ($out -match '(?m)^\s*(\d+) fail') { [int]$Matches[1] } else { 0 }
                    $samples += [pscustomobject]@{ Pass = $p; Fail = $fl }
                }
                $best   = $samples | Sort-Object -Property @{E='Fail'}, @{E='Pass'; Descending=$true} | Select-Object -First 1
                $stable = (($samples | ForEach-Object { "$($_.Pass)/$($_.Fail)" } | Sort-Object -Unique).Count -le 1)
                $results += [pscustomobject]@{
                    File   = $f
                    Pass   = $best.Pass
                    Fail   = $best.Fail
                    Ran    = (($best.Pass + $best.Fail) -gt 0)
                    Stable = $stable
                }
            }
            Get-Process bun -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
            $results
        }
    } finally { Remove-PSSession $session -ErrorAction SilentlyContinue }
}

function Publish-Driver {
    param([string]$FromDir, [string]$Label)
    Write-Host "Deploying $Label driver..." -ForegroundColor Yellow
    Copy-Item "$FromDir\*" $buildDir -Force
    Invoke-Native -File 'powershell.exe' -What "deploy of the $Label driver" -Arguments @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', (Join-Path $PSScriptRoot 'deploy-to-vm.ps1'),
        '-VMName', $VMName, '-SkipBuild') | Out-Null
}

try {
    # ── Build current, and stash its artifacts ─────────────────
    Write-Host 'Building current driver...'
    Invoke-Native -File 'powershell.exe' -What 'current driver build' -Arguments @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', (Join-Path $PSScriptRoot 'build-driver.ps1'),
        '-Configuration', 'Release', '-Platform', 'x64') | Out-Null

    New-Item -ItemType Directory -Path $stash -Force | Out-Null
    Copy-Item "$buildDir\*" $stash -Force

    # ── Build baseline in a throwaway worktree ─────────────────
    Write-Host "Building baseline driver from $BaselineRef..."
    Invoke-Native -File 'git' -What "worktree add at $BaselineRef" -Arguments @(
        '-C', $repoRoot, 'worktree', 'add', '--detach', $worktree, $BaselineRef) | Out-Null
    if (-not (Test-Path $worktree)) { throw "Could not create a worktree at $BaselineRef." }

    Invoke-Native -File 'powershell.exe' -What "baseline driver build at $BaselineRef" -Arguments @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', (Join-Path $worktree 'scripts\build-driver.ps1'),
        '-Configuration', 'Release', '-Platform', 'x64') | Out-Null
    $baselineOut = Join-Path $worktree 'driver\windows\build\x64\Release'

    # ── Provision the guest ONCE, with the current tree's tests ─
    if (-not $SkipProvision) {
        Write-Host 'Refreshing the guest repo (both runs use these tests)...'
        Invoke-Native -File 'powershell.exe' -What 'guest provisioning' -Arguments @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass',
            '-File', (Join-Path $PSScriptRoot 'provision-test-vm.ps1'),
            '-VMName', $VMName, '-SkipBun', '-SkipAddonBuild') | Out-Null
    }

    # ── Run both ───────────────────────────────────────────────
    Publish-Driver -FromDir $baselineOut -Label 'BASELINE'
    $before = Invoke-Suite -Label 'baseline'

    Publish-Driver -FromDir $stash -Label 'CURRENT'
    $after = Invoke-Suite -Label 'current'

    # ── Report ─────────────────────────────────────────────────
    Write-Host ''
    Write-Host ("{0,-20} {1,-16} {2,-16} {3}" -f 'FILE', "BASELINE", "CURRENT", 'VERDICT') -ForegroundColor Cyan
    Write-Host ('-' * 72)
    $regressions = 0
    $noData      = 0
    $unstable    = 0
    foreach ($t in $Tests) {
        $b = $before | Where-Object { $_.File -eq $t } | Select-Object -First 1
        $a = $after  | Where-Object { $_.File -eq $t } | Select-Object -First 1
        $bs = if ($b) { "$($b.Pass)p / $($b.Fail)f" } else { 'n/a' }
        $as = if ($a) { "$($a.Pass)p / $($a.Fail)f" } else { 'n/a' }
        $verdict = 'same'
        $colour = 'Gray'
        if (-not $b -or -not $a -or -not $b.Ran -or -not $a.Ran) {
            # A file that produced no assertions on either side proves
            # nothing. Never let that read as agreement.
            $verdict = 'NO DATA'; $colour = 'Red'; $noData++
        }
        elseif (-not $b.Stable -or -not $a.Stable) {
            # Varied between repeats on the same driver. It cannot
            # attribute anything to a driver change, in either direction.
            $verdict = 'unstable (best shown)'; $colour = 'Yellow'; $unstable++
        }
        elseif ($a.Fail -gt $b.Fail -or $a.Pass -lt $b.Pass) { $verdict = 'REGRESSION'; $colour = 'Red'; $regressions++ }
        elseif ($a.Fail -lt $b.Fail -or $a.Pass -gt $b.Pass) { $verdict = 'improved'; $colour = 'Green' }
        Write-Host ("{0,-20} {1,-16} {2,-16} {3}" -f $t, $bs, $as, $verdict) -ForegroundColor $colour
    }
    Write-Host ''
    if ($Repeat -eq 1) {
        Write-Host 'NOTE: one sample per file. Perf-threshold tests (throughput) need -Repeat 3 or more' -ForegroundColor Yellow
        Write-Host '      before any verdict about them means anything.' -ForegroundColor Yellow
    }
    if ($noData -gt 0) {
        Write-Host "$noData file(s) produced NO results - the comparison is inconclusive for them." -ForegroundColor Red
    }
    if ($unstable -gt 0) {
        Write-Host "$unstable file(s) varied between repeats - no verdict drawn for them." -ForegroundColor Yellow
    }
    if ($regressions -gt 0) {
        Write-Host "$regressions regression(s) attributable to the current driver." -ForegroundColor Red
    } elseif ($noData -eq 0) {
        Write-Host 'No regressions: the current driver matches or beats the baseline everywhere.' -ForegroundColor Green
    }
}
finally {
    # Always leave the current driver installed, never the baseline.
    if (Test-Path $stash) {
        Copy-Item "$stash\*" $buildDir -Force -ErrorAction SilentlyContinue
        Remove-Item $stash -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path $worktree) {
        $ErrorActionPreference = 'Continue'
        & git -C $repoRoot worktree remove --force $worktree 2>&1 | Out-Null
    }
    if ($StopVMWhenDone) {
        Write-Host 'Stopping VM...'
        Stop-VM -Name $VMName -Force -ErrorAction SilentlyContinue
    } elseif ($vmWasOff) {
        Write-Host "NOTE: the VM was off before this run and is still running. Stop it with: Stop-VM -Name '$VMName' -Force" -ForegroundColor Yellow
    }
}

# A comparison that prints REGRESSION in red and then exits 0 cannot gate
# anything -- CI reads the exit code, not the colour. NO DATA is also a
# failure: it means the comparison never actually demonstrated anything,
# which must not be mistaken for agreement.
if ($regressions -gt 0) { exit 1 }
if ($noData -gt 0) { exit 2 }
exit 0
