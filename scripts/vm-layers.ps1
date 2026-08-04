#Requires -Version 5.1
<#
.SYNOPSIS
    Docker-style layered VM images on Hyper-V differencing disks.

.DESCRIPTION
    Dot-source for the layer model shared by build-vm-layer.ps1 and
    run-tests-in-vm.ps1.

    A Hyper-V differencing VHDX *is* a container layer: it stores only
    what changed relative to a read-only parent. Stacking them gives the
    same properties Docker gets — build the expensive part once, share it
    across runs, and throw away only the top.

        L0  base    ghostcom-base-<winbuild>.vhdx     Windows + testsigning
              ^ built by build-vm-image.ps1, once per Windows build
        L1  deps    layer-deps-<key>.vhdx             bun + Node + VC++ runtime
              ^ NO project code. Reusable by any project needing this
                toolchain (e.g. thisisfinedev), which is why it is not
                named after GhostCOM.
        L2  repo    layer-repo-<key>.vhdx             repo + node_modules
              ^ the `bun install` that costs ~45s every cold run
        L3  run     run-<id>.avhdx                    EPHEMERAL
              ^ current fork checkout, driver install, build, test.
                Deleted after each run.

    Only L3 is writable. Every parent is sealed read-only, because a
    differencing child is silently invalidated if its parent changes —
    the single most destructive mistake available here.

.NOTES
    Cache keys are content-derived, like an image tag:

      deps key = hash of the requested toolchain spec (node version,
                 bun channel, whether the VC++ runtime is wanted)
      repo key = hash of the files that determine node_modules
                 (bun.lock + the package.json files)

    Change a dependency and the key changes, so the stale layer is
    ignored rather than silently reused. Each layer gets a sidecar
    .json manifest recording what it actually contains, so a layer can
    be inspected without booting it.

    Layers are NOT sysprepped, so every VM built from one shares a
    machine SID. That is fine here because vm-guard.ps1 permits only one
    test VM running at a time; it would not be fine if they were ever
    domain-joined or run concurrently.
#>

Set-StrictMode -Version Latest

function Get-VmImageRoot {
    <#
    .SYNOPSIS
        Directory holding base images and layers.
    #>
    $root = $null
    try { $root = (Get-VMHost -ErrorAction Stop).VirtualHardDiskPath } catch { }
    if (-not $root) { $root = Join-Path $env:PUBLIC 'Documents\Hyper-V\Virtual Hard Disks' }
    if (-not (Test-Path $root)) { New-Item -ItemType Directory -Path $root -Force | Out-Null }
    return $root
}

function Get-ContentKey {
    <#
    .SYNOPSIS
        Short, stable hash of a string. The layer's "tag".
    #>
    param([Parameter(Mandatory)][string]$Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text))
        return -join ($bytes[0..5] | ForEach-Object { $_.ToString('x2') })
    } finally { $sha.Dispose() }
}

function Get-DepsSpec {
    <#
    .SYNOPSIS
        The toolchain this layer is supposed to contain.
    .DESCRIPTION
        Node defaults to the HOST's version so in-VM results stay
        comparable with host results. Bun is a channel rather than a
        pin because its installer only ever fetches latest; the manifest
        records what actually landed.
    #>
    param([string]$NodeVersion = '')

    if (-not $NodeVersion) {
        $cmd = Get-Command node -ErrorAction SilentlyContinue
        $v = if ($cmd) { & $cmd.Source --version } else { $null }
        $NodeVersion = if ($v -match '^v(\d+\.\d+\.\d+)$') { $Matches[1] } else { '22.20.0' }
    }
    return [ordered]@{
        node     = $NodeVersion
        bun      = 'latest'
        vcredist = 'vs17-x64'
        schema   = 1
    }
}

function Get-RepoSpec {
    <#
    .SYNOPSIS
        The inputs that decide what node_modules looks like.
    .DESCRIPTION
        Deliberately NOT the git commit. Source changes land in the
        ephemeral layer; only dependency changes should invalidate this
        one, or every commit would trigger a multi-minute rebuild.
    #>
    param([Parameter(Mandatory)][string]$RepoRoot)

    $parts = @()

    # bun.lock is the resolved graph, so hash it whole.
    $lock = Join-Path $RepoRoot 'bun.lock'
    $parts += if (Test-Path $lock) {
        "bun.lock:$((Get-FileHash -Path $lock -Algorithm SHA256).Hash)"
    } else { 'bun.lock:absent' }

    # package.json: hash ONLY the dependency fields, not the whole file.
    #
    # Hashing the file wholesale means adding an unrelated script entry
    # invalidates a multi-minute layer rebuild for a change that cannot
    # affect node_modules. That happened immediately: merging another
    # session's work added a "check:spawn" script and the cached repo
    # layer was discarded for it.
    foreach ($rel in @('package.json', 'node\package.json')) {
        $p = Join-Path $RepoRoot $rel
        if (-not (Test-Path $p)) { $parts += "${rel}:absent"; continue }
        try {
            $j = Get-Content -LiteralPath $p -Raw | ConvertFrom-Json
            $deps = [ordered]@{}
            foreach ($field in @('dependencies', 'devDependencies', 'peerDependencies',
                                 'optionalDependencies', 'trustedDependencies', 'overrides', 'resolutions')) {
                if ($j.PSObject.Properties.Name -contains $field) {
                    # Sort by name so key order in the file cannot change the hash.
                    $sorted = [ordered]@{}
                    foreach ($prop in ($j.$field.PSObject.Properties | Sort-Object Name)) {
                        $sorted[$prop.Name] = "$($prop.Value)"
                    }
                    $deps[$field] = $sorted
                }
            }
            $parts += "${rel}:$($deps | ConvertTo-Json -Depth 6 -Compress)"
        } catch {
            # Unparseable package.json: fall back to the whole file rather
            # than silently treating it as having no dependencies.
            $parts += "${rel}:raw:$((Get-FileHash -Path $p -Algorithm SHA256).Hash)"
        }
    }
    return [ordered]@{ inputs = $parts; schema = 2 }
}

function Get-LayerPath {
    param(
        [Parameter(Mandatory)][ValidateSet('deps', 'repo')][string]$Layer,
        [Parameter(Mandatory)][string]$Key
    )
    Join-Path (Get-VmImageRoot) "layer-$Layer-$Key.vhdx"
}

function Get-LayerManifestPath {
    param([Parameter(Mandatory)][string]$LayerPath)
    [IO.Path]::ChangeExtension($LayerPath, '.json')
}

function Test-LayerSealed {
    <#
    .SYNOPSIS
        A layer counts as usable only if the disk exists AND its
        manifest says the build finished. A VHDX left behind by a build
        that died half-way would otherwise be reused as if complete.
    #>
    param([Parameter(Mandatory)][string]$LayerPath)

    if (-not (Test-Path -LiteralPath $LayerPath)) { return $false }
    $m = Get-LayerManifestPath $LayerPath
    if (-not (Test-Path -LiteralPath $m)) { return $false }
    try {
        $j = Get-Content -LiteralPath $m -Raw | ConvertFrom-Json
        return [bool]$j.sealed
    } catch { return $false }
}

function Find-BaseImage {
    param([string]$BaseImage = '')
    if ($BaseImage) {
        if (-not (Test-Path -LiteralPath $BaseImage)) { throw "Base image not found: $BaseImage" }
        return $BaseImage
    }
    $found = Get-ChildItem -LiteralPath (Get-VmImageRoot) -Filter 'ghostcom-base-*.vhdx' `
                           -File -ErrorAction SilentlyContinue |
             Sort-Object Name -Descending | Select-Object -First 1
    if (-not $found) {
        throw @"
No base image in $(Get-VmImageRoot).

Build one first (once per Windows build):
    .\scripts\build-vm-image.ps1
"@
    }
    return $found.FullName
}

function New-DiffDisk {
    <#
    .SYNOPSIS
        Create a differencing VHDX, refusing to build on a writable parent.
    #>
    param(
        [Parameter(Mandatory)][string]$Parent,
        [Parameter(Mandatory)][string]$Path
    )

    if (-not (Test-Path -LiteralPath $Parent)) { throw "Parent disk missing: $Parent" }

    # A writable parent is how a whole layer stack gets silently
    # corrupted: any write to it invalidates every descendant, and
    # nothing reports that until a child fails to boot.
    if (-not (Get-Item -LiteralPath $Parent).IsReadOnly) {
        throw "Parent is writable, refusing to stack on it: $Parent`nSeal it first (Set-LayerSealed) or pass a sealed layer."
    }

    if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force }
    New-VHD -Path $Path -ParentPath $Parent -Differencing | Out-Null
    return $Path
}

function Set-LayerSealed {
    <#
    .SYNOPSIS
        Mark a finished layer read-only and write its manifest.
    #>
    param(
        [Parameter(Mandatory)][string]$LayerPath,
        [Parameter(Mandatory)][hashtable]$Manifest
    )

    $Manifest['sealed'] = $true
    $Manifest | ConvertTo-Json -Depth 6 |
        Set-Content -LiteralPath (Get-LayerManifestPath $LayerPath) -Encoding UTF8
    Set-ItemProperty -LiteralPath $LayerPath -Name IsReadOnly -Value $true
}

function Set-LayerUnsealed {
    <#
    .SYNOPSIS
        Make a layer writable again so it can be rebuilt in place.
        Refuses while anything still descends from it.
    #>
    param([Parameter(Mandatory)][string]$LayerPath)

    $children = @(Get-VM -ErrorAction SilentlyContinue |
        Get-VMHardDiskDrive -ErrorAction SilentlyContinue |
        Where-Object {
            $v = Get-VHD -Path $_.Path -ErrorAction SilentlyContinue
            while ($v -and $v.ParentPath) {
                if ($v.ParentPath -eq $LayerPath) { return $true }
                $v = Get-VHD -Path $v.ParentPath -ErrorAction SilentlyContinue
            }
            return $false
        })
    if ($children.Count -gt 0) {
        throw "Cannot unseal $LayerPath -- $($children.Count) VM disk(s) still descend from it."
    }
    if (Test-Path -LiteralPath $LayerPath) {
        Set-ItemProperty -LiteralPath $LayerPath -Name IsReadOnly -Value $false
    }
}

function Get-LayerChain {
    <#
    .SYNOPSIS
        Describe a disk's full ancestry, newest first. For diagnostics.
    #>
    param([Parameter(Mandatory)][string]$Path)

    $out = @()
    $cur = $Path
    while ($cur) {
        $v = Get-VHD -Path $cur -ErrorAction SilentlyContinue
        if (-not $v) { break }
        $out += [pscustomobject]@{
            Name     = Split-Path $cur -Leaf
            Type     = $v.VhdType
            SizeGB   = [math]::Round($v.FileSize / 1GB, 2)
            ReadOnly = (Get-Item -LiteralPath $cur -ErrorAction SilentlyContinue).IsReadOnly
        }
        $cur = $v.ParentPath
    }
    return $out
}
