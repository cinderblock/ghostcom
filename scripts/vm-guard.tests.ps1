#Requires -Version 5.1
<#
.SYNOPSIS
    Self-test for scripts/vm-guard.ps1.

.DESCRIPTION
    Run with a GhostCOM test VM present (running or off):

        powershell -NoProfile -ExecutionPolicy Bypass -File scripts\vm-guard.tests.ps1

    Exits 0 if every check passes, 1 otherwise.

    The check that actually matters is #5: a SECOND PROCESS must be
    refused while the lock is held. A guard that only works inside one
    process is not a guard -- the failure it exists to prevent is two
    separate script invocations racing, and that can only be tested by
    spawning a real second powershell.exe.

    Read-only with respect to Hyper-V: no VM is started, stopped, or
    modified. Only the lock is taken and released.
#>
[CmdletBinding()]
param(
    [string]$VMName = 'GhostCOM-Test'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'vm-guard.ps1')

$fail = 0
function Check($ok, $label, $detail) {
    if ($ok) { Write-Host "  PASS  $label" -ForegroundColor Green }
    else { Write-Host "  FAIL  $label" -ForegroundColor Red; $script:fail++ }
    if ($detail) { Write-Host "        $detail" -ForegroundColor DarkGray }
}

Write-Host "vm-guard self-test" -ForegroundColor Cyan
Write-Host "------------------" -ForegroundColor Cyan

# 1 -- discovery
$vms = @(Get-GcomTestVM)
Check ($vms.Count -ge 1) "Get-GcomTestVM finds at least one test VM" `
    (($vms | ForEach-Object { "$($_.Name) [$($_.State)]" }) -join ', ')

# 2 -- the run's own target VM may be running; that is a normal redeploy
$ok = $true
try { Assert-GcomSingleVM -VMName $VMName } catch { $ok = $false }
Check $ok "own target VM is not treated as a conflict"

# 3 -- a different VM, while one is running, must be refused.
#      Only meaningful if something is actually running.
$running = @($vms | Where-Object { $_.State -ne 'Off' })
if ($running.Count -gt 0) {
    $refused = $false
    try { Assert-GcomSingleVM -VMName 'GhostCOM-DoesNotExist' } catch { $refused = $true }
    Check $refused "a second VM is refused while another runs"
} else {
    Write-Host "  SKIP  second-VM refusal (no test VM currently running)" -ForegroundColor Yellow
}

# 4/5 -- cross-process mutual exclusion
Enter-GcomVmLock -VMName $VMName -Activity 'selftest'
Check $true "lock acquired"

$childFile = Join-Path ([IO.Path]::GetTempPath()) 'gcom-lock-child.ps1'
@"
. '$(Join-Path $PSScriptRoot 'vm-guard.ps1')'
try {
    Enter-GcomVmLock -VMName '$VMName' -Activity 'intruder'
    Write-Output 'ACQUIRED'
    Exit-GcomVmLock
} catch { Write-Output 'REFUSED' }
"@ | Set-Content -Path $childFile -Encoding UTF8

$out = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $childFile 2>&1 | Out-String).Trim()
Check ($out -match 'REFUSED') "a second PROCESS is refused while the lock is held" $out

# 6/7 -- and succeeds once released
Exit-GcomVmLock
$out2 = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $childFile 2>&1 | Out-String).Trim()
Check ($out2 -match 'ACQUIRED') "the lock is reusable after release" $out2

Remove-Item $childFile -Force -ErrorAction SilentlyContinue

Write-Host ""
if ($fail -eq 0) { Write-Host "All checks passed." -ForegroundColor Green; exit 0 }
Write-Host "$fail check(s) failed." -ForegroundColor Red
exit 1
