#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    Build a cached VM image layer (Docker-style) on a differencing VHDX.

.DESCRIPTION
    Layers, cheapest-to-rebuild last:

        base   ghostcom-base-<winbuild>.vhdx   build-vm-image.ps1, per Windows build
        deps   layer-deps-<key>.vhdx           bun + Node + VC++ runtime, NO project code
        repo   layer-repo-<key>.vhdx           repo + node_modules

    Each is a differencing disk off the one above, sealed read-only when
    finished. A test run then gets an ephemeral child off `repo`, which
    is discarded afterwards -- so the expensive parts (OS install, bun +
    Node download, `bun install`) happen once and are shared.

    The `deps` layer deliberately contains no project code, so another
    project on this host with the same toolchain (e.g. thisisfinedev)
    can stack its own repo layer on the identical parent.

    Cache keys are content-derived. `deps` keys on the requested
    toolchain spec; `repo` keys on the files that determine
    node_modules (bun.lock, package.json). Change a dependency and the
    key changes, so a stale layer is ignored rather than silently
    reused. Source changes do NOT invalidate the repo layer -- they land
    in the ephemeral layer -- or every commit would trigger a rebuild.

.PARAMETER Layer
    deps, repo, or all.

.PARAMETER Force
    Rebuild even if a sealed layer with the same key exists.

.EXAMPLE
    .\scripts\build-vm-layer.ps1 -Layer all
    .\scripts\build-vm-layer.ps1 -Layer repo -Force
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [ValidateSet('deps', 'repo', 'all')][string]$Layer = 'all',
    [string]$BaseImage = '',
    [string]$NodeVersion = '',
    [string]$AdminUser = 'gcom',
    [string]$AdminPassword = 'GhostCOM!23',
    [ValidateRange(1, 120)][int]$ReadyTimeoutMinutes = 20,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'vm-layers.ps1')
. (Join-Path $PSScriptRoot 'vm-guard.ps1')

$repoRoot  = Split-Path -Parent $PSScriptRoot
$builderVM = 'GhostCOM-LayerBuild'

Write-Host 'VM image layers' -ForegroundColor Cyan
Write-Host '===============' -ForegroundColor Cyan

# Building a layer boots a VM, so it takes the same host-wide lock as a
# test run. Otherwise a layer build and a suite run could be up at once,
# which is exactly the thing the guard exists to prevent.
Enter-GcomVmLock -VMName $builderVM -Activity 'build-vm-layer'

$cred = New-Object System.Management.Automation.PSCredential(
    $AdminUser, (ConvertTo-SecureString $AdminPassword -AsPlainText -Force))

function Remove-BuilderVM {
    $vm = Get-VM -Name $builderVM -ErrorAction SilentlyContinue
    if (-not $vm) { return }
    if ($vm.State -ne 'Off') { Stop-VM -Name $builderVM -TurnOff -Force -ErrorAction SilentlyContinue }
    Get-VMSnapshot -VMName $builderVM -ErrorAction SilentlyContinue | Remove-VMSnapshot -ErrorAction SilentlyContinue
    Remove-VM -Name $builderVM -Force -ErrorAction SilentlyContinue
}

function Start-BuilderVM {
    <#
    .SYNOPSIS
        Boot a throwaway VM on $DiskPath and wait until it answers.
    #>
    param([Parameter(Mandatory)][string]$DiskPath)

    Remove-BuilderVM
    New-VM -Name $builderVM -Generation 2 -MemoryStartupBytes 4GB `
           -VHDPath $DiskPath -SwitchName 'Default Switch' | Out-Null
    Set-VM -Name $builderVM -ProcessorCount 4 -AutomaticCheckpointsEnabled $false `
           -CheckpointType Standard
    # Secure Boot off is mandatory: a test-signed driver will not load
    # with it on, and a layer built with it on would poison every child.
    Set-VMFirmware -VMName $builderVM -EnableSecureBoot Off
    Enable-VMIntegrationService -VMName $builderVM -Name 'Guest Service Interface'
    Set-GcomVmMarker -VMName $builderVM
    Start-VM -Name $builderVM

    # Wait for the READINESS MARKER, not merely for PowerShell Direct to
    # answer. Those are different moments and the gap is minutes:
    # PowerShell Direct starts responding while the guest is still inside
    # OOBE running FirstLogonCommands as a temporary account. Work
    # started in that window gets torn down mid-flight when the real
    # logon happens -- observed here as the Node MSI dying with
    # "The Hyper-V socket target process has ended."
    #
    # new-test-vm.ps1 already learned this; C:\ghostcom-image-ready.txt
    # is written by the last FirstLogonCommand, so it is the signal that
    # OOBE finished and the real account is logged on.
    Write-Host '  waiting for the guest to finish first-boot provisioning...' -ForegroundColor DarkGray
    $deadline = (Get-Date).AddMinutes($ReadyTimeoutMinutes)
    $sawDirect = $false
    while ((Get-Date) -lt $deadline) {
        $marker = $null
        try {
            $marker = Invoke-Command -VMName $builderVM -Credential $cred -ErrorAction Stop `
                          -ScriptBlock { Test-Path C:\ghostcom-image-ready.txt }
            if (-not $sawDirect) {
                $sawDirect = $true
                Write-Host '  PowerShell Direct answering; waiting for OOBE to finish...' -ForegroundColor DarkGray
            }
        } catch { }
        if ($marker) {
            # Settle briefly: the marker is written by the last
            # FirstLogonCommand, which is not quite the same instant as
            # the shell being idle.
            Start-Sleep -Seconds 10
            Write-Host '  guest provisioned and logged on.' -ForegroundColor Green
            return
        }
        Start-Sleep -Seconds 10
    }
    throw "Builder guest never finished first-boot provisioning within $ReadyTimeoutMinutes minutes. Console: vmconnect localhost '$builderVM'"
}

function Stop-BuilderVM {
    <#
    .SYNOPSIS
        Shut the guest down CLEANLY and detach, so the layer is
        crash-consistent. A TurnOff here can leave the filesystem mid-write
        and every descendant inherits that damage.
    #>
    Write-Host '  shutting the guest down cleanly...' -ForegroundColor DarkGray
    Stop-VM -Name $builderVM -Force -ErrorAction SilentlyContinue
    $deadline = (Get-Date).AddMinutes(10)
    while ((Get-Date) -lt $deadline) {
        if ((Get-VM -Name $builderVM -ErrorAction SilentlyContinue).State -eq 'Off') { break }
        Start-Sleep -Seconds 3
    }
    $st = (Get-VM -Name $builderVM -ErrorAction SilentlyContinue).State
    if ($st -ne 'Off') { throw "Builder VM did not shut down (state: $st). Refusing to seal a possibly-inconsistent layer." }
    Remove-BuilderVM
}

try {
    $base = Find-BaseImage -BaseImage $BaseImage
    Write-Host "base: $(Split-Path $base -Leaf)" -ForegroundColor Gray
    if (-not (Get-Item -LiteralPath $base).IsReadOnly) {
        Write-Host '  sealing base image read-only' -ForegroundColor Yellow
        Set-ItemProperty -LiteralPath $base -Name IsReadOnly -Value $true
    }

    # ── deps ───────────────────────────────────────────────────
    $depsSpec = Get-DepsSpec -NodeVersion $NodeVersion
    $depsKey  = Get-ContentKey (($depsSpec | ConvertTo-Json -Compress))
    $depsPath = Get-LayerPath -Layer 'deps' -Key $depsKey
    Write-Host "deps layer: $(Split-Path $depsPath -Leaf)  (node $($depsSpec.node))" -ForegroundColor Gray

    if ($Layer -in @('deps', 'all')) {
        if ((Test-LayerSealed $depsPath) -and -not $Force) {
            Write-Host '  cached, skipping.' -ForegroundColor Green
        } else {
            Write-Host '  building...' -ForegroundColor Yellow
            Set-LayerUnsealed $depsPath
            New-DiffDisk -Parent $base -Path $depsPath | Out-Null
            Start-BuilderVM -DiskPath $depsPath

            & (Join-Path $PSScriptRoot 'provision-test-vm.ps1') `
                -VMName $builderVM -AdminUser $AdminUser -AdminPassword $AdminPassword `
                -NodeVersion $depsSpec.node -SkipRepo -SkipAddonBuild

            $installed = Invoke-Command -VMName $builderVM -Credential $cred -ScriptBlock {
                $ErrorActionPreference = 'Continue'
                $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
                $bunExe  = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
                [pscustomobject]@{
                    node = if ($nodeCmd) { & $nodeCmd.Source --version } else { $null }
                    bun  = if (Test-Path $bunExe) { & $bunExe --version } else { $null }
                    vc   = Test-Path 'C:\Windows\System32\vcruntime140.dll'
                }
            }
            if (-not $installed.node -or -not $installed.bun -or -not $installed.vc) {
                throw "deps layer incomplete: node=$($installed.node) bun=$($installed.bun) vcruntime=$($installed.vc)"
            }
            Stop-BuilderVM
            Set-LayerSealed -LayerPath $depsPath -Manifest @{
                layer     = 'deps'
                key       = $depsKey
                spec      = $depsSpec
                installed = @{ node = "$($installed.node)"; bun = "$($installed.bun)"; vcruntime = [bool]$installed.vc }
                parent    = (Split-Path $base -Leaf)
            }
            Write-Host "  sealed (node $($installed.node), bun $($installed.bun))" -ForegroundColor Green
        }
    }

    # ── repo ───────────────────────────────────────────────────
    if ($Layer -in @('repo', 'all')) {
        if (-not (Test-LayerSealed $depsPath)) {
            throw "deps layer is not built. Run: .\scripts\build-vm-layer.ps1 -Layer deps"
        }
        $repoSpec = Get-RepoSpec -RepoRoot $repoRoot
        $repoKey  = Get-ContentKey (($repoSpec | ConvertTo-Json -Compress))
        $repoPath = Get-LayerPath -Layer 'repo' -Key $repoKey
        Write-Host "repo layer: $(Split-Path $repoPath -Leaf)" -ForegroundColor Gray

        if ((Test-LayerSealed $repoPath) -and -not $Force) {
            Write-Host '  cached, skipping.' -ForegroundColor Green
        } else {
            Write-Host '  building...' -ForegroundColor Yellow
            Set-LayerUnsealed $repoPath
            New-DiffDisk -Parent $depsPath -Path $repoPath | Out-Null
            Start-BuilderVM -DiskPath $repoPath

            & (Join-Path $PSScriptRoot 'provision-test-vm.ps1') `
                -VMName $builderVM -AdminUser $AdminUser -AdminPassword $AdminPassword `
                -SkipBun -SkipNode -SkipVcRedist

            Stop-BuilderVM
            Set-LayerSealed -LayerPath $repoPath -Manifest @{
                layer  = 'repo'
                key    = $repoKey
                spec   = $repoSpec
                parent = (Split-Path $depsPath -Leaf)
            }
            Write-Host '  sealed.' -ForegroundColor Green
        }
    }
}
finally {
    Remove-BuilderVM
    Exit-GcomVmLock
}

Write-Host ''
Write-Host 'Layers:' -ForegroundColor Cyan
Get-ChildItem -LiteralPath (Get-VmImageRoot) -Filter 'layer-*.vhdx' -File -ErrorAction SilentlyContinue |
    ForEach-Object {
        $sealed = if (Test-LayerSealed $_.FullName) { 'sealed' } else { 'INCOMPLETE' }
        "  {0,-42} {1,7:N2} GB  {2}" -f $_.Name, ($_.Length / 1GB), $sealed
    }
Write-Host ''
Write-Host 'Run the suite on an ephemeral layer:' -ForegroundColor Cyan
Write-Host '  .\scripts\run-tests-in-vm.ps1 -Ephemeral'
