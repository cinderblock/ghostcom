#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    Install bun and the repo into the test VM so the real suite can run.

.DESCRIPTION
    The Go smoke test (smoke-test-vm.ps1) needs nothing in the guest
    because that binding is pure syscall. The bun suite is the actual
    acceptance run - error injection, throughput, port scaling, suite
    hygiene - and it needs a JS runtime plus the compiled N-API addon.
    This puts both in place.

    What goes over:
      * bun, installed from bun.sh inside the guest (it has network)
      * the repo, minus node_modules / Rust target / .git / build output
      * the prebuilt addon (node/addon/ghostcom.node), because the guest
        has no Rust toolchain and should not need one

    Transfer is a single zip over PowerShell Direct rather than
    per-file Copy-Item, which is dramatically faster over VMBus for a
    tree this size.

    Run deploy-to-vm.ps1 first (or after) to get the driver itself in;
    this script only handles the userspace half.

.PARAMETER VMName
.PARAMETER AdminUser
.PARAMETER AdminPassword
    Guest identity, matching what build-vm-image.ps1 baked in.

.PARAMETER SkipBun
    Assume bun is already installed in the guest.

.PARAMETER SkipAddonBuild
    Reuse node/addon/ghostcom.node instead of rebuilding it on the host.

.EXAMPLE
    .\provision-test-vm.ps1
    .\deploy-to-vm.ps1
    .\run-tests-in-vm.ps1
#>

[CmdletBinding()]
param(
    [string]$VMName = 'GhostCOM-Test',
    [string]$AdminUser = 'gcom',
    [string]$AdminPassword = 'GhostCOM!23',
    [switch]$SkipBun,
    [switch]$SkipAddonBuild
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = Split-Path -Parent $PSScriptRoot
$guestRepo = 'C:\ghostcom-repo'

Write-Host "Provision $VMName for the bun suite" -ForegroundColor Cyan
Write-Host '===================================' -ForegroundColor Cyan

$vm = Get-VM -Name $VMName -ErrorAction SilentlyContinue
if (-not $vm -or $vm.State -ne 'Running') {
    throw "VM '$VMName' is not running."
}

# ── Make sure the addon exists ─────────────────────────────────
$addon = Join-Path $repoRoot 'node\addon\ghostcom.node'
if (-not $SkipAddonBuild) {
    Write-Host 'Building the N-API addon on the host...'
    Push-Location $repoRoot
    try {
        & bun run build:node
        if ($LASTEXITCODE -ne 0) { throw "bun run build:node failed ($LASTEXITCODE)." }
    } finally { Pop-Location }
}
if (-not (Test-Path $addon)) {
    throw "No addon at $addon. Run without -SkipAddonBuild, or `bun run build:node` at the repo root."
}
Write-Host ("  addon {0:N0} bytes" -f (Get-Item $addon).Length) -ForegroundColor Gray

# ── Stage the payload ──────────────────────────────────────────
#
# Explicit include list rather than "copy everything except", so a new
# heavyweight directory appearing in the repo cannot silently balloon
# the transfer.
$staging = Join-Path $env:TEMP "ghostcom-provision-$PID"
if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
New-Item -ItemType Directory -Path $staging -Force | Out-Null

$rootFiles = @('package.json', 'bun.lock', 'tsconfig.json')
foreach ($f in $rootFiles) {
    $src = Join-Path $repoRoot $f
    if (Test-Path $src) { Copy-Item $src (Join-Path $staging $f) -Force }
}

# node/: sources, compiled output, tests, and the built addon only.
$nodeDirs = @('ts', 'dist', 'tests', 'examples')
foreach ($d in $nodeDirs) {
    $src = Join-Path $repoRoot "node\$d"
    if (Test-Path $src) {
        Copy-Item $src (Join-Path $staging "node\$d") -Recurse -Force
    }
}
foreach ($f in @('package.json', 'tsconfig.json')) {
    $src = Join-Path $repoRoot "node\$f"
    if (Test-Path $src) {
        New-Item -ItemType Directory -Path (Join-Path $staging 'node') -Force | Out-Null
        Copy-Item $src (Join-Path $staging "node\$f") -Force
    }
}
New-Item -ItemType Directory -Path (Join-Path $staging 'node\addon') -Force | Out-Null
Copy-Item $addon (Join-Path $staging 'node\addon\ghostcom.node') -Force
foreach ($f in @('index.d.ts', 'package.json')) {
    $src = Join-Path $repoRoot "node\addon\$f"
    if (Test-Path $src) { Copy-Item $src (Join-Path $staging "node\addon\$f") -Force }
}

# scripts/: the test runner and its helpers.
New-Item -ItemType Directory -Path (Join-Path $staging 'scripts') -Force | Out-Null
Get-ChildItem (Join-Path $repoRoot 'scripts') -File |
    Where-Object { $_.Extension -in '.ts', '.ps1', '.js' } |
    ForEach-Object { Copy-Item $_.FullName (Join-Path $staging "scripts\$($_.Name)") -Force }

$zip = Join-Path $env:TEMP "ghostcom-provision-$PID.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging '*') -DestinationPath $zip -CompressionLevel Optimal
$zipMb = (Get-Item $zip).Length / 1MB
Write-Host ("  payload {0:N1} MB zipped" -f $zipMb) -ForegroundColor Gray

# ── Ship it ────────────────────────────────────────────────────
$cred = New-Object System.Management.Automation.PSCredential(
    $AdminUser, (ConvertTo-SecureString $AdminPassword -AsPlainText -Force))
$session = New-PSSession -VMName $VMName -Credential $cred

try {
    if (-not $SkipBun) {
        Write-Host 'Installing bun in the guest (needs guest network)...'
        $bunResult = Invoke-Command -Session $session -ScriptBlock {
            $bunExe = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
            if (Test-Path $bunExe) { return "already installed ($(& $bunExe --version))" }

            # TLS 1.2 must be forced: Windows PowerShell 5.1 still
            # negotiates SSL3/TLS1.0 by default here, and the download
            # then fails with a bare "could not create SSL/TLS secure
            # channel" that reads like a network fault.
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $ErrorActionPreference = 'Stop'
            try {
                # Download to a file and run it as a script, rather than
                # piping into Invoke-Expression. The installer writes a
                # curl-style progress bar straight to the host, which a
                # remote runspace cannot service.
                #
                # Running it as a script file is necessary but NOT
                # sufficient: `2>&1 | Out-Null` still routes the child's
                # output through the runspace, and the progress writes
                # break it there. The observed failure was the exception
                # message coming back as literal curl progress --
                # "FAILED: #=#=#" -- with the install having done
                # nothing. Redirect EVERY stream (*>) to a file inside
                # the guest so nothing crosses the runspace boundary at
                # all. Verified: same installer, same guest, exit 0 and
                # bun 1.3.14 present.
                $inst = Join-Path $env:TEMP 'bun-install.ps1'
                $log  = Join-Path $env:TEMP 'bun-install.log'
                Invoke-WebRequest -Uri 'https://bun.sh/install.ps1' -UseBasicParsing -OutFile $inst
                & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $inst *> $log
                $rc = $LASTEXITCODE
                Remove-Item $inst -Force -ErrorAction SilentlyContinue
                if (Test-Path $bunExe) { return "installed ($(& $bunExe --version))" }
                # Only the tail, and only on failure: the log is mostly
                # progress-bar noise.
                $tail = (Get-Content $log -Tail 5 -ErrorAction SilentlyContinue) -join ' / '
                return "FAILED: installer exited $rc but bun.exe is absent. $tail"
            } catch {
                return "FAILED: $($_.Exception.Message)"
            }
        }
        Write-Host "  bun: $bunResult" -ForegroundColor Gray
        if ("$bunResult" -like 'FAILED*') { throw "Could not install bun in the guest. $bunResult" }
    }

    # ── Visual C++ runtime ─────────────────────────────────────
    #
    # The N-API addon is an MSVC-built DLL and links vcruntime140 /
    # msvcp140, which a fresh Windows image does not ship. Without this
    # the addon fails to load with
    #     ERR_DLOPEN_FAILED: LoadLibrary failed: The specified module
    #     could not be found.
    # which names no missing DLL and reads like a corrupt .node file.
    Write-Host 'Ensuring the Visual C++ runtime is present in the guest...'
    $vcResult = Invoke-Command -Session $session -ScriptBlock {
        if (Test-Path 'C:\Windows\System32\vcruntime140.dll') { return 'already present' }
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $exe = Join-Path $env:TEMP 'vc_redist.x64.exe'
        try {
            Invoke-WebRequest -Uri 'https://aka.ms/vs/17/release/vc_redist.x64.exe' `
                              -UseBasicParsing -OutFile $exe
            $p = Start-Process $exe -ArgumentList '/install', '/quiet', '/norestart' -Wait -PassThru
            Remove-Item $exe -Force -ErrorAction SilentlyContinue
            if (Test-Path 'C:\Windows\System32\vcruntime140.dll') { return "installed (exit $($p.ExitCode))" }
            return "FAILED: installer exit $($p.ExitCode) but vcruntime140.dll is still absent"
        } catch {
            return "FAILED: $($_.Exception.Message)"
        }
    }
    Write-Host "  VC++ runtime: $vcResult" -ForegroundColor Gray
    if ("$vcResult" -like 'FAILED*') { throw "Could not install the VC++ runtime. $vcResult" }

    Write-Host "Copying the repo payload to $guestRepo ..."
    Invoke-Command -Session $session -ArgumentList $guestRepo -ScriptBlock {
        param($d)
        if (Test-Path $d) { Remove-Item $d -Recurse -Force }
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
    Copy-Item -Path $zip -Destination 'C:\ghostcom-repo.zip' -ToSession $session -Force
    Invoke-Command -Session $session -ArgumentList $guestRepo -ScriptBlock {
        param($d)
        Expand-Archive -Path 'C:\ghostcom-repo.zip' -DestinationPath $d -Force
        Remove-Item 'C:\ghostcom-repo.zip' -Force
    }
    Write-Host '  Copied and expanded.' -ForegroundColor Gray

    Write-Host 'Running bun install in the guest...'
    $inst = Invoke-Command -Session $session -ArgumentList $guestRepo -ScriptBlock {
        param($d)
        # bun lands in %USERPROFILE%\.bun\bin and the PATH change does
        # not reach this already-running session.
        $bun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
        if (-not (Test-Path $bun)) { $bun = (Get-Command bun -ErrorAction SilentlyContinue).Source }
        if (-not $bun) { return 'FAILED: bun not found in guest' }
        Set-Location $d
        $out = & $bun install 2>&1 | Out-String
        [pscustomobject]@{ Output = $out; ExitCode = $LASTEXITCODE }
    }
    Write-Host (($inst.Output -split "`n" | Select-Object -Last 8) -join "`n")

    # The exit code used to be stringified into the output and never
    # tested, so a failed `bun install` printed in grey and the script
    # went on to report "Guest provisioned". Every later step then failed
    # for reasons that looked nothing like a missing dependency.
    if ($inst -is [string] -or $inst.ExitCode -ne 0) {
        $detail = if ($inst -is [string]) { $inst } else { $inst.Output }
        throw "bun install failed in the guest (exit $(if ($inst -is [string]) { 'n/a' } else { $inst.ExitCode })):`n$detail"
    }

    Write-Host 'Verifying the guest can load the addon...'
    $probe = Invoke-Command -Session $session -ArgumentList $guestRepo -ScriptBlock {
        param($d)
        $bun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
        Set-Location $d
        # Written to a file rather than passed with -e: PowerShell strips
        # the inner double quotes on the way to the native process, so
        # the require() path arrives unquoted and bun fails to parse it.
        $probeJs = Join-Path $d 'addon-probe.mjs'
        $src = 'import { createRequire } from "module";' + "`n" +
               'const require = createRequire(import.meta.url);' + "`n" +
               'const a = require("./node/addon/ghostcom.node");' + "`n" +
               'console.log("addon exports: " + Object.keys(a).sort().join(", "));'
        Set-Content -LiteralPath $probeJs -Value $src -Encoding ASCII
        $out = & $bun $probeJs 2>&1 | Out-String
        Remove-Item $probeJs -Force -ErrorAction SilentlyContinue
        $out
    }
    Write-Host "  $($probe.Trim())" -ForegroundColor Gray

    # Assert, don't just print. An ERR_DLOPEN_FAILED here means the VC++
    # runtime is missing or the addon was built for the wrong arch --
    # both of which surface much later as baffling test failures. This
    # exact failure mode is recorded in ATTEMPTS.md as having cost real
    # debugging time.
    if ($probe -notmatch 'addon exports:') {
        throw @"
The guest could not load the native addon:

$($probe.Trim())

The addon is present but not loadable. Usual causes: the VC++
redistributable did not install, or node/addon/ghostcom.node was built
for a different architecture than the guest.
"@
    }
}
finally {
    if ($session) { Remove-PSSession $session -ErrorAction SilentlyContinue }
    Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host "Guest provisioned. Repo at $guestRepo" -ForegroundColor Green
Write-Host 'Next: .\scripts\deploy-to-vm.ps1   then   .\scripts\run-tests-in-vm.ps1'
