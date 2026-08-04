#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    Run the full GhostCOM test suite inside the test VM and bring the
    results back to the host.

.DESCRIPTION
    The end-to-end entry point. One command, no human in the loop:

        .\scripts\run-tests-in-vm.ps1

    What it does, in order:

      1. Takes the machine-wide VM lock (see vm-guard.ps1) so two runs
         cannot share the host.
      2. Rolls the VM back to a known state, so a driver that bugchecked
         or wedged the guest last time cannot poison this run.
      3. Deploys the freshly built, test-signed driver.
      4. Runs scripts/run-tests.ts IN THE GUEST.
      5. Copies allure-results/ back and regenerates the report on the
         host.
      6. Exits with the guest suite's exit code.

    Why it runs run-tests.ts rather than `bun test` per file: that script
    is where all the hard-won logic lives -- it judges results from the
    JUnit XML instead of trusting bun's exit code (which has reported 0
    after writing no XML at all), spares pre-existing ports from cleanup,
    kills orphaned bun processes between files, and drops crash
    breadcrumbs. compare-drivers.ps1 scrapes "N pass / N fail" off stdout
    and throws all of that away; this does not.

.PARAMETER RestoreTo
    Checkpoint to roll back to before the run. Defaults to 'provisioned'
    if it exists, else 'clean'.

    Two checkpoints, because they cost very different amounts:
      clean       - post-OOBE, nothing installed. Restoring means a full
                    re-provision (bun + VC++ redist + repo), minutes.
      provisioned - bun and the repo present, no driver installed. This
                    is the correct per-run baseline: the driver is the
                    thing under test, so it is the only thing that must
                    be fresh.

    The 'provisioned' checkpoint is created automatically the first time
    this script provisions a guest.

.PARAMETER NoRestore
    Skip the rollback and test against the guest as it stands. Useful
    when iterating on a single failure; NOT safe for a result you intend
    to trust.

.EXAMPLE
    .\scripts\run-tests-in-vm.ps1
    .\scripts\run-tests-in-vm.ps1 -NoRestore -SkipDeploy
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$VMName = 'GhostCOM-Test',
    [string]$AdminUser = 'gcom',
    [string]$AdminPassword = 'GhostCOM!23',
    [string]$RestoreTo,
    [switch]$NoRestore,
    [switch]$SkipDeploy,
    [switch]$SkipProvision,
    [switch]$StopVMWhenDone,
    # Docker-style: build a throwaway VM on a differencing disk off the
    # sealed `repo` image layer, run, extract results, destroy it. No
    # checkpoints, no state carried between runs, nothing to roll back.
    [switch]$Ephemeral,
    [ValidateRange(5, 480)][int]$TimeoutMinutes = 90
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'vm-guard.ps1')

$repoRoot   = Split-Path -Parent $PSScriptRoot
$resultsDir = Join-Path $repoRoot 'allure-results'
$guestRepo  = 'C:\ghostcom-repo'

# Rename before announcing, or the banner reports the persistent VM for
# a run that never touches it.
if ($Ephemeral) { $VMName = "GhostCOM-Run-$PID" }

Write-Host 'GhostCOM suite in VM' -ForegroundColor Cyan
Write-Host '====================' -ForegroundColor Cyan
Write-Host "  VM:   $VMName$(if ($Ephemeral) { ' (ephemeral)' })"
Write-Host "  repo: $repoRoot"

# ── Concurrency ────────────────────────────────────────────────
Enter-GcomVmLock -VMName $VMName -Activity 'run-tests-in-vm'

$cred = New-Object System.Management.Automation.PSCredential(
    $AdminUser, (ConvertTo-SecureString $AdminPassword -AsPlainText -Force))

$ephemeralDisk = $null

if ($Ephemeral) {
    # ── Ephemeral run layer ────────────────────────────────────
    #
    # A differencing disk off the sealed `repo` layer, thrown away when
    # the run ends. This is the container model: the expensive layers
    # (OS, toolchain, node_modules) are shared and read-only, and a run
    # can only ever dirty its own top layer. No checkpoints to restore,
    # no state to leak between runs, and a bugchecked guest costs
    # nothing to discard.
    . (Join-Path $PSScriptRoot 'vm-layers.ps1')

    $repoSpec = Get-RepoSpec -RepoRoot $repoRoot
    $repoKey  = Get-ContentKey (($repoSpec | ConvertTo-Json -Compress))
    $repoLayer = Get-LayerPath -Layer 'repo' -Key $repoKey

    if (-not (Test-LayerSealed $repoLayer)) {
        throw @"
No sealed repo layer for this dependency set ($repoKey).

Build the layers first (cached; only re-runs when deps change):
    .\scripts\build-vm-layer.ps1 -Layer all
"@
    }

    # .vhdx, not .avhdx: Hyper-V names its own checkpoint disks .avhdx,
    # but New-VHD refuses to create one ("the file extension is
    # invalid"). This is an ordinary differencing disk that we manage.
    $ephemeralDisk = Join-Path (Get-VmImageRoot) "run-$PID.vhdx"
    Write-Host "ephemeral layer off $(Split-Path $repoLayer -Leaf)" -ForegroundColor Gray
    New-DiffDisk -Parent $repoLayer -Path $ephemeralDisk | Out-Null

    New-VM -Name $VMName -Generation 2 -MemoryStartupBytes 4GB `
           -VHDPath $ephemeralDisk -SwitchName 'Default Switch' | Out-Null
    Set-VM -Name $VMName -ProcessorCount 4 -AutomaticCheckpointsEnabled $false
    Set-VMFirmware -VMName $VMName -EnableSecureBoot Off
    Enable-VMIntegrationService -VMName $VMName -Name 'Guest Service Interface'
    Set-GcomVmMarker -VMName $VMName
    Start-VM -Name $VMName
    Write-Host "  VM '$VMName' started." -ForegroundColor Green
} else {
    $vm = Get-VM -Name $VMName -ErrorAction SilentlyContinue
    if (-not $vm) {
        throw "VM '$VMName' does not exist. Create it: .\scripts\new-test-vm.ps1"
    }
}

function Wait-GuestReady {
    param([int]$Minutes = 10)
    $deadline = (Get-Date).AddMinutes($Minutes)
    while ((Get-Date) -lt $deadline) {
        try {
            Invoke-Command -VMName $VMName -Credential $cred -ScriptBlock { 1 } -ErrorAction Stop | Out-Null
            return $true
        } catch { Start-Sleep -Seconds 5 }
    }
    return $false
}

# ── Roll back to a known state ─────────────────────────────────
#
# This is the step that makes a run trustworthy. Without it, a bugcheck
# or a wedged driver from the previous run silently becomes this run's
# starting condition, and the failures it produces get attributed to
# whatever changed in the driver since.
# An ephemeral run has nothing to roll back to and nothing worth
# keeping: the disk itself is the rollback, and it is deleted at the end.
if (-not $NoRestore -and -not $Ephemeral) {
    if (-not $RestoreTo) {
        $RestoreTo = if (Get-VMSnapshot -VMName $VMName -Name 'provisioned' -ErrorAction SilentlyContinue) {
            'provisioned'
        } elseif (Get-VMSnapshot -VMName $VMName -Name 'clean' -ErrorAction SilentlyContinue) {
            'clean'
        } else { $null }
    }

    if (-not $RestoreTo) {
        Write-Warning "No 'provisioned' or 'clean' checkpoint on '$VMName' -- running without rollback. Results are not guaranteed clean."
    } else {
        $snap = Get-VMSnapshot -VMName $VMName -Name $RestoreTo -ErrorAction SilentlyContinue
        if (-not $snap) { throw "Checkpoint '$RestoreTo' does not exist on '$VMName'." }
        Write-Host "Rolling back to checkpoint '$RestoreTo'..." -ForegroundColor Yellow

        # Hyper-V refuses a restore while the VM is mid-transition, with
        # the distinctly unhelpful "failed to change state / the
        # operation cannot be performed while the object is in its
        # current state". The usual cause is an AVHDX merge still
        # running after a checkpoint was deleted -- it happens in the
        # background, reports nothing, and can outlast the command that
        # triggered it. Wait for the VM to settle, then retry.
        $deadline = (Get-Date).AddMinutes(10)
        $restored = $false
        $lastErr = $null
        while (-not $restored -and (Get-Date) -lt $deadline) {
            $v = Get-VM -Name $VMName
            if ($v.Status -ne 'Operating normally') {
                Write-Host "  waiting for VM to settle (status: $($v.Status))..." -ForegroundColor DarkGray
                Start-Sleep -Seconds 10
                continue
            }
            try {
                Restore-VMSnapshot -VMName $VMName -Name $RestoreTo -Confirm:$false -ErrorAction Stop
                $restored = $true
            } catch {
                $lastErr = $_
                Write-Host "  restore refused, retrying in 10s..." -ForegroundColor DarkGray
                Start-Sleep -Seconds 10
            }
        }
        if (-not $restored) {
            throw "Could not restore checkpoint '$RestoreTo' within 10 minutes. Last error: $lastErr"
        }
        Write-Host '  restored.' -ForegroundColor Green
    }
}

if ((Get-VM -Name $VMName).State -ne 'Running') {
    Write-Host 'Starting VM...'
    Start-VM -Name $VMName
}

Write-Host 'Waiting for PowerShell Direct...' -ForegroundColor Yellow
if (-not (Wait-GuestReady -Minutes 10)) {
    throw "Guest '$VMName' never became reachable over PowerShell Direct. Console: vmconnect localhost '$VMName'"
}
Write-Host '  guest reachable.' -ForegroundColor Green

# ── Provision (once) ───────────────────────────────────────────
$hasRepo = Invoke-Command -VMName $VMName -Credential $cred -ArgumentList $guestRepo -ScriptBlock {
    param($p) Test-Path (Join-Path $p 'package.json')
}

if ($Ephemeral) {
    # The repo layer carries the repo AND node_modules, but at the
    # commit the layer was built from. Overlay the CURRENT fork's
    # sources on top -- that is the whole point of the ephemeral layer,
    # and it must not wipe the cached node_modules underneath.
    Write-Host 'Overlaying the current checkout onto the repo layer...' -ForegroundColor Yellow
    try {
        & (Join-Path $PSScriptRoot 'provision-test-vm.ps1') `
            -VMName $VMName -AdminUser $AdminUser -AdminPassword $AdminPassword `
            -Overlay -SkipBun -SkipNode -SkipVcRedist
    } catch {
        throw "overlay onto the repo layer failed: $_"
    }
} elseif (-not $SkipProvision -and -not $hasRepo) {
    Write-Host 'Guest has no repo -- provisioning...' -ForegroundColor Yellow
    # No $LASTEXITCODE check here, deliberately. These are PowerShell
    # scripts invoked in-process, so $LASTEXITCODE still holds whatever
    # the last NATIVE command inside them set -- cargo, msbuild, signtool
    # -- not the script's outcome. Testing it produces spurious failures
    # for successful runs. (This is the same trap this branch fixes in
    # deploy-to-vm.ps1's call to build-driver.ps1, where the fix was to
    # spawn a child process; here the scripts throw on failure and
    # $ErrorActionPreference = 'Stop' propagates that, so letting the
    # exception travel is both simpler and correct.)
    try {
        & (Join-Path $PSScriptRoot 'provision-test-vm.ps1') `
            -VMName $VMName -AdminUser $AdminUser -AdminPassword $AdminPassword
    } catch {
        throw "provision-test-vm.ps1 failed: $_"
    }

    # Snapshot the provisioned-but-driverless state, so every later run
    # rolls back to here in seconds instead of re-provisioning.
    if (-not (Get-VMSnapshot -VMName $VMName -Name 'provisioned' -ErrorAction SilentlyContinue)) {
        Write-Host "Taking checkpoint 'provisioned'..." -ForegroundColor Yellow
        Checkpoint-VM -Name $VMName -SnapshotName 'provisioned'
    }
} elseif (-not $hasRepo) {
    throw "Guest has no repo at $guestRepo and -SkipProvision was passed."
}

# ── Deploy the driver under test ───────────────────────────────
if (-not $SkipDeploy) {
    Write-Host 'Deploying driver...' -ForegroundColor Yellow
    # Same reasoning as the provision call above: let the exception
    # propagate rather than trusting $LASTEXITCODE from an in-process
    # PowerShell script.
    try {
        & (Join-Path $PSScriptRoot 'deploy-to-vm.ps1') `
            -VMName $VMName -AdminUser $AdminUser -AdminPassword $AdminPassword
    } catch {
        throw "deploy-to-vm.ps1 failed: $_"
    }
}

# ── Run the suite in the guest ─────────────────────────────────
Write-Host ''
Write-Host "Running suite in guest (timeout ${TimeoutMinutes}m)..." -ForegroundColor Cyan

$session = New-PSSession -VMName $VMName -Credential $cred
$suite = $null
try {
    # Run inside a job so a wedged guest cannot hang the host forever.
    # A hung suite is the common failure mode here, per the repo's own
    # run-tests skill, and there was previously no watchdog anywhere in
    # the VM path.
    $job = Invoke-Command -Session $session -AsJob -ArgumentList $guestRepo -ScriptBlock {
        param($repo)
        # A remote scriptblock inherits the client's
        # $ErrorActionPreference ('Stop' here), which turns any native
        # stderr write into a terminating error carrying that text as
        # its message. A test suite writes to stderr constantly -- bun's
        # own progress, every failing assertion -- so under 'Stop' the
        # run would die on its first diagnostic and report it as an
        # infrastructure fault. The suite is judged by its exit code and
        # its JUnit XML, never by stderr.
        $ErrorActionPreference = 'Continue'
        Set-Location $repo
        # Pick up anything installed since this guest last booted --
        # notably Node.js, whose MSI edits the machine PATH. run-tests.ts
        # decides whether to run the node half of the suite by probing
        # `node --version`, and a stale PATH makes it skip silently while
        # still exiting 0.
        $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
                    [Environment]::GetEnvironmentVariable('Path', 'User') + ';' +
                    (Join-Path $env:USERPROFILE '.bun\bin')
        $bun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
        if (-not (Test-Path $bun)) { $bun = 'bun' }
        $env:GCOM_SKIP_ALLURE_REPORT = '1'

        # Start-Process -Wait, NOT `& $bun ... | Out-String`.
        #
        # A PowerShell pipeline stays open until every handle to the
        # write end of the pipe closes -- including handles inherited by
        # GRANDCHILDREN. run-tests.ts times a hung test file out and
        # moves on, but the orphaned bun process survives holding that
        # handle, so the pipeline never closes and the whole remote
        # command hangs forever even though the suite finished. Measured
        # three times: the suite completed every file and wrote its
        # summary, then sat for 20-40 minutes behind two orphans.
        #
        # Start-Process -Wait waits on process exit instead, which
        # orphans cannot extend, and file redirection happens at the OS
        # level rather than through a pipeline we have to drain.
        $log    = Join-Path $env:TEMP 'gcom-suite-out.log'
        $errLog = Join-Path $env:TEMP 'gcom-suite-err.log'
        $p = Start-Process -FilePath $bun `
                           -ArgumentList 'run', 'scripts/run-tests.ts' `
                           -WorkingDirectory $repo `
                           -RedirectStandardOutput $log `
                           -RedirectStandardError $errLog `
                           -NoNewWindow -Wait -PassThru
        $rc = $p.ExitCode

        # Reap anything the suite left behind. An orphan holds companion
        # handles open and wedges the NEXT run's first test file, which
        # is the single most common cause of an apparent hang here.
        # taskkill /T /F rather than Stop-Process: a process wedged in a
        # kernel wait ignores Stop-Process without reporting failure.
        foreach ($proc in @(Get-CimInstance Win32_Process -Filter "Name='bun.exe'" -ErrorAction SilentlyContinue)) {
            & taskkill.exe /PID $proc.ProcessId /T /F *> $null
        }

        $out = ''
        foreach ($f in @($log, $errLog)) {
            if (Test-Path $f) { $out += (Get-Content $f -Raw -ErrorAction SilentlyContinue) }
        }
        [pscustomobject]@{ ExitCode = $rc; Output = $out }
    }

    if (-not (Wait-Job $job -Timeout ($TimeoutMinutes * 60))) {
        Stop-Job $job -ErrorAction SilentlyContinue
        throw "Suite exceeded ${TimeoutMinutes} minutes in the guest. The VM is left running for inspection: vmconnect localhost '$VMName'"
    }
    $suite = Receive-Job $job
    Remove-Job $job -Force -ErrorAction SilentlyContinue

    if ($suite -and $suite.Output) {
        Write-Host ''
        Write-Host '── guest output (tail) ──' -ForegroundColor DarkGray
        ($suite.Output -split "`r?`n" | Select-Object -Last 40) | ForEach-Object {
            Write-Host "  $_" -ForegroundColor Gray
        }
    }

    # ── Bring results back ─────────────────────────────────────
    #
    # The whole point of running run-tests.ts rather than scraping
    # stdout: allure-results/ holds per-test JUnit XML, which the host
    # can turn into the same report a host-side run produces.
    Write-Host ''
    Write-Host 'Copying allure-results/ back to host...' -ForegroundColor Yellow
    $guestResults = Join-Path $guestRepo 'allure-results'
    $hasResults = Invoke-Command -Session $session -ArgumentList $guestResults -ScriptBlock {
        param($p) Test-Path $p
    }

    if ($hasResults) {
        if (Test-Path $resultsDir) { Remove-Item $resultsDir -Recurse -Force }
        New-Item -ItemType Directory -Path $resultsDir -Force | Out-Null
        Copy-Item -FromSession $session -Path (Join-Path $guestResults '*') `
                  -Destination $resultsDir -Recurse -Force -ErrorAction Stop
        $n = @(Get-ChildItem $resultsDir -File -ErrorAction SilentlyContinue).Count
        Write-Host "  $n file(s) copied to $resultsDir" -ForegroundColor Green
    } else {
        Write-Warning "Guest wrote no allure-results/. The suite likely died before any test file finished."
    }
} finally {
    Remove-PSSession $session -ErrorAction SilentlyContinue
}

# ── Regenerate the report on the host ──────────────────────────
if (Test-Path $resultsDir) {
    Push-Location $repoRoot
    try {
        & bun run scripts/generate-allure-report.ts
        if ($LASTEXITCODE -ne 0) { Write-Warning "Allure report generation exited $LASTEXITCODE." }
    } catch {
        Write-Warning "Could not regenerate the Allure report: $_"
    } finally { Pop-Location }
}

# ── Discard the ephemeral layer ────────────────────────────────
#
# Deliberately AFTER the copy-back and the report: destroying the disk
# is what makes the run reproducible, but doing it before the results
# are safely on the host would throw away the only thing worth keeping.
if ($Ephemeral) {
    Write-Host ''
    Write-Host 'Discarding the ephemeral layer...' -ForegroundColor Yellow
    $vmNow = Get-VM -Name $VMName -ErrorAction SilentlyContinue
    if ($vmNow) {
        if ($vmNow.State -ne 'Off') { Stop-VM -Name $VMName -TurnOff -Force -ErrorAction SilentlyContinue }
        Get-VMSnapshot -VMName $VMName -ErrorAction SilentlyContinue | Remove-VMSnapshot -ErrorAction SilentlyContinue
        Remove-VM -Name $VMName -Force -ErrorAction SilentlyContinue
    }
    if ($ephemeralDisk -and (Test-Path -LiteralPath $ephemeralDisk)) {
        # Only ever delete a differencing disk. A mis-set parent must not
        # be able to take a sealed layer -- or the base image -- with it.
        $v = Get-VHD -Path $ephemeralDisk -ErrorAction SilentlyContinue
        if ($v -and $v.VhdType -eq 'Differencing') {
            Remove-Item -LiteralPath $ephemeralDisk -Force -ErrorAction SilentlyContinue
            Write-Host "  removed $(Split-Path $ephemeralDisk -Leaf)" -ForegroundColor Gray
        } else {
            Write-Warning "Refusing to delete $ephemeralDisk -- it is not a differencing disk."
        }
    }
} elseif ($StopVMWhenDone) {
    Write-Host "Stopping '$VMName'..." -ForegroundColor Yellow
    Stop-VM -Name $VMName -Force -ErrorAction SilentlyContinue
}

# ── Verdict ────────────────────────────────────────────────────
Write-Host ''
$code = if ($suite) { $suite.ExitCode } else { 1 }
if ($code -eq 0) {
    Write-Host 'Suite PASSED in the VM.' -ForegroundColor Green
} else {
    Write-Host "Suite FAILED in the VM (exit $code)." -ForegroundColor Red
    Write-Host "  Report: $(Join-Path $repoRoot 'allure-report\index.html')" -ForegroundColor Gray
}
exit $code
