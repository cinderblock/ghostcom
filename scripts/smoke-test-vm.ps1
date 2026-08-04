#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    Exercise the installed driver inside the test VM.

.DESCRIPTION
    A fast functional check to run after deploy-to-vm.ps1, covering the
    paths a driver refactor is most likely to break:

      * control device reachable, version IOCTL answers
      * port create / list / destroy
      * PDO enumeration - Windows' own SerialPort.GetPortNames() sees it
      * serial IOCTLs - baud, line control, DTR/RTS round-trip
      * data path - bytes written to COM<N> arrive at the companion

    The client is the repo's Go CLI, chosen because the Go binding is
    pure syscall with no cgo: it cross-builds on the host into a single
    static exe and needs nothing installed in the guest. The bun suite
    is the real 23-test acceptance run, but it needs bun plus the built
    Node addon in the guest, which this deliberately does not require.

    It copies its own client in every run, because deploy-to-vm.ps1
    clears C:\GhostCOM before staging the driver package.

.PARAMETER VMName
    Target VM. Must be running with the driver already installed.

.PARAMETER SkipBuild
    Reuse a previously built client instead of rebuilding it.

.EXAMPLE
    .\deploy-to-vm.ps1; .\smoke-test-vm.ps1
#>

[CmdletBinding()]
param(
    [string]$VMName = 'GhostCOM-Test',
    [string]$AdminUser = 'gcom',
    [string]$AdminPassword = 'GhostCOM!23',
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'vm-guard.ps1')
Enter-GcomVmLock -VMName $VMName -Activity 'smoke-test-vm'

$repoRoot = Split-Path -Parent $PSScriptRoot
$cliPath  = Join-Path $env:TEMP 'ghostcom-smoke-cli.exe'

Write-Host "GhostCOM smoke test -> $VMName" -ForegroundColor Cyan
Write-Host '==============================' -ForegroundColor Cyan

# ── Build the guest-side client ────────────────────────────────
if (-not $SkipBuild) {
    if (-not (Get-Command go -ErrorAction SilentlyContinue)) {
        throw 'Go is not on PATH, so the test client cannot be built. Install Go, or pass -SkipBuild if a client already exists.'
    }
    Write-Host 'Building Go CLI (static, no cgo)...'
    Push-Location (Join-Path $repoRoot 'go')
    try {
        $env:CGO_ENABLED = '0'
        & go build -o $cliPath ./cmd/ghostcom
        if ($LASTEXITCODE -ne 0) { throw "go build failed ($LASTEXITCODE)." }
    } finally { Pop-Location }
}
if (-not (Test-Path $cliPath)) { throw "No client at $cliPath. Re-run without -SkipBuild." }
Write-Host ("  client {0:N0} bytes" -f (Get-Item $cliPath).Length) -ForegroundColor Gray

# ── Connect ────────────────────────────────────────────────────
$cred = New-Object System.Management.Automation.PSCredential(
    $AdminUser, (ConvertTo-SecureString $AdminPassword -AsPlainText -Force))
$session = New-PSSession -VMName $VMName -Credential $cred

try {
    $guestExe = 'C:\GhostCOM\ghostcom-smoke.exe'
    Invoke-Command -Session $session -ScriptBlock {
        New-Item -ItemType Directory -Path 'C:\GhostCOM' -Force | Out-Null
    }
    Copy-Item -Path $cliPath -Destination $guestExe -ToSession $session -Force

    $result = Invoke-Command -Session $session -ArgumentList $guestExe -ScriptBlock {
        param($exe)
        # Inherited from the client, which runs under 'Stop'. Every
        # check below judges the CLI by what it printed; under 'Stop' a
        # single stderr write would abort the whole set and lose the
        # checks that had already passed.
        $ErrorActionPreference = 'Continue'
        $checks = New-Object System.Collections.Generic.List[object]
        function Check($name, $ok, $detail) {
            $checks.Add([pscustomobject]@{ Check = $name; Pass = [bool]$ok; Detail = "$detail" })
        }

        # -- driver reachable -------------------------------------
        $status = (& $exe status 2>&1 | Out-String)
        Check 'control device reachable' ($status -match 'driver:\s+reachable') `
              (($status -split "`n" | Where-Object { $_ -match 'driver:' }) -join '; ').Trim()

        $ver = (& $exe version 2>&1 | Out-String)
        Check 'version IOCTL answers' ($ver -match 'protocol:') ($ver -replace "`r?`n", ' ').Trim()

        # -- create -----------------------------------------------
        $before = [System.IO.Ports.SerialPort]::GetPortNames()
        $created = (& $exe create 2>&1 | Out-String)
        Check 'port create' ($created -match 'Created COM(\d+)') $created.Trim()

        $listing = (& $exe list 2>&1 | Out-String)
        $row = ($listing -split "`n" | Where-Object { $_ -match '^COM\d+' } | Select-Object -First 1)
        if (-not $row) { Check 'port appears in list' $false $listing.Trim(); return $checks }
        $com = ($row -split '\s+')[0]
        $idx = ($row -split '\s+')[1]
        Check 'port appears in list' $true "$com (companion $idx)"

        $after = [System.IO.Ports.SerialPort]::GetPortNames()
        Check 'PDO enumerated by Windows' ($after -contains $com) `
              ("before=[{0}] after=[{1}]" -f ($before -join ','), ($after -join ','))

        # -- data path + serial IOCTLs ----------------------------
        $rx = 'C:\GhostCOM\smoke-rx.bin'
        if (Test-Path $rx) { Remove-Item $rx -Force }
        $p = Start-Process $exe -ArgumentList '--attach', $idx, '--no-input' `
                -RedirectStandardOutput $rx -RedirectStandardError 'C:\GhostCOM\smoke-rx.err' `
                -PassThru -WindowStyle Hidden
        Start-Sleep -Seconds 2

        $sp = New-Object System.IO.Ports.SerialPort($com, 115200, 'None', 8, 'One')
        $sp.ReadTimeout = 2000; $sp.WriteTimeout = 2000
        $sp.Open()

        # Each of these drives an IOCTL_SERIAL_* handler whose lock
        # regions the C++ migration rewrites.
        $sp.DtrEnable = $true
        $sp.RtsEnable = $true
        $sp.BaudRate  = 57600
        $sp.DataBits  = 7
        $sp.StopBits  = 'Two'
        $sp.Parity    = 'Even'
        $roundTrip = ($sp.BaudRate -eq 57600) -and ($sp.DataBits -eq 7) -and
                     ($sp.StopBits -eq 'Two')  -and ($sp.Parity -eq 'Even') -and
                     $sp.DtrEnable -and $sp.RtsEnable
        Check 'serial IOCTL round-trip' $roundTrip `
              "baud=$($sp.BaudRate) data=$($sp.DataBits) stop=$($sp.StopBits) parity=$($sp.Parity) dtr=$($sp.DtrEnable) rts=$($sp.RtsEnable)"

        $sp.DataBits = 8; $sp.StopBits = 'One'; $sp.Parity = 'None'

        # Multiple chunks, to push the ring and the drain-to-reads path
        # rather than a single trivially-buffered write.
        $expected = ''
        foreach ($i in 1..20) {
            $msg = "CHUNK$i-ABCDEFGHIJKLMNOPQRSTUVWXYZ`n"
            $sp.Write($msg); $expected += $msg
        }
        Start-Sleep -Seconds 3
        $sp.Close()
        Start-Sleep -Seconds 1
        if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
        Start-Sleep -Seconds 1

        $got = if (Test-Path $rx) { [System.IO.File]::ReadAllText($rx) } else { '' }
        $chunks = ([regex]::Matches($got, 'CHUNK\d+')).Count
        Check 'data path all 20 chunks' ($chunks -eq 20) "$chunks/20 chunks, $($got.Length) of $($expected.Length) bytes"
        Check 'data path byte-exact'    ($got -eq $expected) `
              $(if ($got -eq $expected) { 'identical' } else { "got $($got.Length) bytes, expected $($expected.Length)" })

        # -- destroy ----------------------------------------------
        # The companion handle already closed, which releases the port,
        # so treat an already-gone port as success rather than failure.
        & $exe destroy $idx 2>&1 | Out-Null
        Start-Sleep -Seconds 1
        $final = (& $exe list 2>&1 | Out-String)
        Check 'port cleaned up' ($final -notmatch "^$com\s") $final.Trim()

        return $checks
    }

    Write-Host ''
    $result | Format-Table -AutoSize -Property @{n='';e={ if ($_.Pass) { 'PASS' } else { 'FAIL' } }; width=6},
                                               @{n='Check';e={$_.Check}},
                                               @{n='Detail';e={$_.Detail}}

    $failed = @($result | Where-Object { -not $_.Pass })
    if ($failed.Count -gt 0) {
        Write-Host "$($failed.Count) of $($result.Count) checks FAILED." -ForegroundColor Red
        exit 1
    }
    Write-Host "All $($result.Count) checks passed." -ForegroundColor Green
}
finally {
    if ($session) { Remove-PSSession $session -ErrorAction SilentlyContinue }
}
