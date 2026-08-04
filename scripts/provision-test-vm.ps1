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
    [switch]$SkipNode,
    [switch]$SkipVcRedist,
    # Install the toolchain only, no project code. This is what makes a
    # `deps` image layer reusable by other projects on this host --
    # see scripts/vm-layers.ps1.
    [switch]$SkipRepo,
    # Land the current checkout on top of an existing repo layer without
    # wiping node_modules, and skip bun install. Used by the ephemeral
    # run layer.
    [switch]$Overlay,
    # Empty means "match the host", so a host-vs-VM result comparison is
    # comparing the driver and not two different Node runtimes. Falls
    # back to a pinned LTS when the host has no node.
    [string]$NodeVersion = '',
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
# Skipped entirely for a toolchain-only run: there is no project code to
# build an addon for, and requiring one would stop a deps layer being
# built on a machine with no repo checked out.
$addon = Join-Path $repoRoot 'node\addon\ghostcom.node'
if (-not $SkipRepo) {
    if (-not $SkipAddonBuild) {
        Write-Host 'Building the N-API addon on the host...'
        Push-Location $repoRoot
        try {
            & bun run build:node
            if ($LASTEXITCODE -ne 0) { throw "bun run build:node failed ($LASTEXITCODE)." }
        } finally { Pop-Location }
    }
    if (-not (Test-Path $addon)) {
        throw "No addon at $addon. Run without -SkipAddonBuild, or run 'bun run build:node' at the repo root."
    }
    Write-Host ("  addon {0:N0} bytes" -f (Get-Item $addon).Length) -ForegroundColor Gray
}

# ── Stage the payload ──────────────────────────────────────────
#
# Explicit include list rather than "copy everything except", so a new
# heavyweight directory appearing in the repo cannot silently balloon
# the transfer.
$staging = Join-Path $env:TEMP "ghostcom-provision-$PID"
$zip     = Join-Path $env:TEMP "ghostcom-provision-$PID.zip"

if (-not $SkipRepo) {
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
#
# Recursive, deliberately. This used to copy only the top level, so when
# run-tests.ts grew an `import from "./lib/spawn.ts"` the guest got a
# runner that could not start:
#   error: Cannot find module './lib/spawn.ts'
# The suite died before any test file ran, wrote no allure-results, and
# the failure surfaced as "the suite died" rather than "a file is
# missing". Subdirectories are part of the runner now.
New-Item -ItemType Directory -Path (Join-Path $staging 'scripts') -Force | Out-Null
Get-ChildItem (Join-Path $repoRoot 'scripts') -File -Recurse |
    Where-Object { $_.Extension -in '.ts', '.ps1', '.js', '.mjs' } |
    ForEach-Object {
        $rel = $_.FullName.Substring((Join-Path $repoRoot 'scripts').Length).TrimStart('\')
        $dest = Join-Path $staging "scripts\$rel"
        New-Item -ItemType Directory -Path (Split-Path $dest -Parent) -Force | Out-Null
        Copy-Item $_.FullName $dest -Force
    }

if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $staging '*') -DestinationPath $zip -CompressionLevel Optimal
$zipMb = (Get-Item $zip).Length / 1MB
Write-Host ("  payload {0:N1} MB zipped" -f $zipMb) -ForegroundColor Gray
} else {
    Write-Host 'Toolchain-only run (-SkipRepo): no project payload staged.' -ForegroundColor Gray
}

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
                # Download to a file and run it as a script rather than
                # piping into Invoke-Expression, so the installer's
                # progress writes are not being marshalled live.
                #
                # The failure this cost two runs to find: bun's installer
                # writes its curl progress bar to STDERR, and under
                # $ErrorActionPreference = 'Stop' PowerShell promotes a
                # native command's stderr into a *terminating*
                # NativeCommandError whose message is that stderr text.
                # So the exception came back as literal "#=#=#" with the
                # install having done nothing, which reads exactly like a
                # network fault and is not one -- DNS resolved and
                # bun.sh returned 200 throughout.
                #
                # Redirecting streams (*> or 2>&1 | Out-Null) does NOT
                # help: the error is raised on the write, before any
                # redirection matters. The preference has to be relaxed
                # across the call. Same family as the note in
                # compare-drivers.ps1's Invoke-Native: judge a native
                # command by its exit code, never by whether it wrote to
                # stderr.
                $inst = Join-Path $env:TEMP 'bun-install.ps1'
                $log  = Join-Path $env:TEMP 'bun-install.log'
                Invoke-WebRequest -Uri 'https://bun.sh/install.ps1' -UseBasicParsing -OutFile $inst

                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $inst *> $log
                    $rc = $LASTEXITCODE
                } finally {
                    $ErrorActionPreference = $prevEap
                }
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
    if (-not $SkipVcRedist) {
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
    }

    # ── Node.js ────────────────────────────────────────────────
    #
    # Without this the node half of the suite skips silently:
    # run-tests.ts probes `node --version`, gets nothing, prints
    # "node suite skipped" and moves on with exit 0. The VM therefore
    # covered strictly less than the host while looking like a full run,
    # and serialport-pkg.node.test.mjs -- the real-world coverage for the
    # `serialport` npm package -- never executed there at all.
    if (-not $SkipNode) {
        if (-not $NodeVersion) {
            # Match the host, so a host-vs-VM comparison isolates the
            # driver rather than also varying the runtime.
            #
            # Probe with Get-Command, not `& node --version 2>$null`: a
            # missing command raises CommandNotFoundException, which is a
            # PowerShell terminating error under ErrorActionPreference =
            # 'Stop'. `2>$null` redirects a process's stderr and cannot
            # suppress it, so the "is node here" check would itself throw
            # on exactly the machines where the answer is no.
            $hostNode = $null
            $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
            if ($nodeCmd) { $hostNode = (& $nodeCmd.Source --version) }
            $NodeVersion = if ($hostNode -match '^v(\d+\.\d+\.\d+)$') { $Matches[1] } else { '22.20.0' }
        }
        Write-Host "Ensuring Node.js v$NodeVersion is present in the guest..."
        $nodeResult = Invoke-Command -Session $session -ArgumentList $NodeVersion -ScriptBlock {
            param($ver)
            # Same reasoning as the host-side probe: Get-Command, not a
            # bare invocation, or the absence we are testing for throws.
            $probe = {
                $c = Get-Command node -ErrorAction SilentlyContinue
                if ($c) { & $c.Source --version } else { $null }
            }
            $existing = & $probe
            if ($existing) { return "already present ($existing)" }
            # Progress bars are the hazard here, not the download -- see
            # the bun installer trap in ATTEMPTS.md. Invoke-WebRequest
            # writes Write-Progress, which a remote runspace services
            # badly and which also makes the transfer dramatically
            # slower. Silencing it is both the fix and the optimisation.
            $ProgressPreference = 'SilentlyContinue'
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $msi = Join-Path $env:TEMP "node-v$ver-x64.msi"
            try {
                Invoke-WebRequest -Uri "https://nodejs.org/dist/v$ver/node-v$ver-x64.msi" `
                                  -UseBasicParsing -OutFile $msi -ErrorAction Stop
            } catch {
                return "FAILED: download of node v$ver failed: $($_.Exception.Message)"
            }
            # msiexec via Start-Process: its own console, so nothing
            # crosses the runspace.
            $p = Start-Process 'msiexec.exe' -ArgumentList '/i', "`"$msi`"", '/quiet', '/norestart' -Wait -PassThru
            Remove-Item $msi -Force -ErrorAction SilentlyContinue
            # The MSI updates the machine PATH, which this already-running
            # session cannot see. Refresh it before probing, or a perfectly
            # good install reads as a failure.
            $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
                        [Environment]::GetEnvironmentVariable('Path', 'User')
            $v = & $probe
            if ($v) { return "installed ($v, msiexec exit $($p.ExitCode))" }
            return "FAILED: msiexec exit $($p.ExitCode) but node is still not on PATH"
        }
        Write-Host "  Node.js: $nodeResult" -ForegroundColor Gray
        if ("$nodeResult" -like 'FAILED*') { throw "Could not install Node.js. $nodeResult" }
    }

    if ($SkipRepo) {
        Write-Host ''
        Write-Host 'Toolchain installed. No repo copied (-SkipRepo).' -ForegroundColor Green
        return
    }

    Write-Host "Copying the repo payload to $guestRepo ..."
    Invoke-Command -Session $session -ArgumentList $guestRepo, [bool]$Overlay -ScriptBlock {
        param($d, $overlay)
        # -Overlay lands the current checkout on top of a cached `repo`
        # image layer. Wiping the directory would take node_modules with
        # it -- the single most expensive thing that layer exists to
        # cache -- so overlay keeps the tree and lets Expand-Archive
        # overwrite file by file.
        if (-not $overlay -and (Test-Path $d)) { Remove-Item $d -Recurse -Force }
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
    Copy-Item -Path $zip -Destination 'C:\ghostcom-repo.zip' -ToSession $session -Force
    Invoke-Command -Session $session -ArgumentList $guestRepo -ScriptBlock {
        param($d)
        Expand-Archive -Path 'C:\ghostcom-repo.zip' -DestinationPath $d -Force
        Remove-Item 'C:\ghostcom-repo.zip' -Force
    }
    Write-Host '  Copied and expanded.' -ForegroundColor Gray

    # In overlay mode node_modules came from the cached `repo` layer and
    # the lockfile is unchanged (a lockfile change would have produced a
    # different layer key), so there is nothing to install.
    if ($Overlay) {
        $haveModules = Invoke-Command -Session $session -ArgumentList $guestRepo -ScriptBlock {
            param($d) Test-Path (Join-Path $d 'node_modules')
        }
        if (-not $haveModules) {
            throw "-Overlay was used but $guestRepo\node_modules is missing. The repo layer is incomplete; rebuild it: .\scripts\build-vm-layer.ps1 -Layer repo -Force"
        }
        Write-Host '  node_modules present from the repo layer; skipping bun install.' -ForegroundColor Gray
    } else {

    Write-Host 'Running bun install in the guest...'
    $inst = Invoke-Command -Session $session -ArgumentList $guestRepo -ScriptBlock {
        param($d)
        # A remote scriptblock inherits the CLIENT's
        # $ErrorActionPreference, and this script runs under 'Stop'.
        # Under 'Stop', anything a native command writes to stderr
        # becomes a terminating error whose message is that stderr text
        # -- and `bun install` reports perfectly normal progress there,
        # so a successful install died with "Saved lockfile" as the
        # error. `2>&1` does not save you: the records still surface as
        # errors. Judge bun by its exit code, which is what the caller
        # checks.
        $ErrorActionPreference = 'Continue'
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
    }

    Write-Host 'Verifying the guest can load the addon...'
    $probe = Invoke-Command -Session $session -ArgumentList $guestRepo -ScriptBlock {
        param($d)
        # Same inherited-'Stop' hazard as the bun install above: this is
        # judged by whether the probe printed its exports, not by
        # whether bun wrote anything to stderr.
        $ErrorActionPreference = 'Continue'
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
