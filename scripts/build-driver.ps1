<#
.SYNOPSIS
    Build the GhostCOM kernel driver.

.DESCRIPTION
    Invokes MSBuild with WDK targets to build the driver.
    Requires Visual Studio and the Windows Driver Kit (WDK) to be installed.

.PARAMETER Configuration
    Build configuration: Debug or Release.

.PARAMETER Platform
    Target platform: x64 or ARM64.

.PARAMETER NoSign
    Skip the self-signing step. By default the script signs the driver
    with the GhostCOMTestCert self-signed cert so it can load on a
    test-signing-enabled machine; pass -NoSign to produce an unsigned
    binary (e.g. for downstream signing by a different CA).
#>

param(
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Release",

    [ValidateSet("x64", "ARM64")]
    [string]$Platform = "x64",

    [switch]$NoSign
)

$ErrorActionPreference = "Stop"

Write-Host "GhostCOM driver build" -ForegroundColor Cyan
Write-Host "=====================" -ForegroundColor Cyan
Write-Host "Configuration: $Configuration"
Write-Host "Platform:      $Platform"
Write-Host ""

$driverDir = Join-Path $PSScriptRoot "..\driver\windows"
$projectFile = Join-Path $driverDir "ghostcom.vcxproj"

# ── ARM64 preflight ───────────────────────────────────────────
# Cross-compiling to ARM64 needs both the MSVC ARM64 toolset and the
# WDK's ARM64 libraries. Neither is installed by default. MSBuild's own
# error for a missing toolset is buried a long way into its output, so
# check up front and say exactly which component is absent.
if ($Platform -eq "ARM64") {
    $wdkArm64 = "${env:ProgramFiles(x86)}\Windows Kits\10\Lib\10.0.26100.0\km\ARM64"
    if (-not (Test-Path $wdkArm64)) {
        throw "WDK ARM64 libraries not found at $wdkArm64. Install the WDK's ARM64 components."
    }

    # The vcxproj pins PlatformToolset v143 (MSVC 14.3x/14.4x), so the
    # ARM64 tools must be that version, in whichever Visual Studio is
    # installed (2022, or 18 with v143 as a side-by-side component).
    $vsWherePre = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    $vsPaths = @(& $vsWherePre -all -products * -property installationPath 2>$null)
    $hasArm64Toolset = $false
    foreach ($p in $vsPaths) {
        if (Get-ChildItem "$p\VC\Tools\MSVC\14.[34]*\bin\Hostx64\arm64\cl.exe" -ErrorAction SilentlyContinue) {
            $hasArm64Toolset = $true; break
        }
    }
    if (-not $hasArm64Toolset) {
        throw "MSVC v143 ARM64 cross toolset not found in: $($vsPaths -join ', '). Install 'MSVC v143 ARM64/ARM64EC build tools' (VS 2022: Microsoft.VisualStudio.Component.VC.Tools.ARM64; VS 18: Microsoft.VisualStudio.Component.VC.14.44.17.14.ARM64)."
    }
}

# ── Check prerequisites ───────────────────────────────────────

# Find MSBuild. -latest alone misses BuildTools; -products * includes them.
$msbuild = $null
$vsWhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (Test-Path $vsWhere) {
    $vsPath = & $vsWhere -latest -products * -property installationPath 2>$null
    if ($vsPath) {
        $msbuild = Get-ChildItem "$vsPath\MSBuild" -Recurse -Filter "MSBuild.exe" |
                   Where-Object { $_.FullName -match "amd64" } |
                   Select-Object -First 1 -ExpandProperty FullName
    }
}

# Fallback: probe well-known BuildTools path directly.
if (-not $msbuild) {
    $candidates = @(
        "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\BuildTools\MSBuild\Current\Bin\amd64\MSBuild.exe",
        "${env:ProgramFiles}\Microsoft Visual Studio\2022\BuildTools\MSBuild\Current\Bin\amd64\MSBuild.exe",
        "${env:ProgramFiles(x86)}\Microsoft Visual Studio\2022\Community\MSBuild\Current\Bin\amd64\MSBuild.exe",
        "${env:ProgramFiles}\Microsoft Visual Studio\2022\Community\MSBuild\Current\Bin\amd64\MSBuild.exe"
    )
    foreach ($c in $candidates) {
        if (Test-Path $c) { $msbuild = $c; break }
    }
}

if (-not $msbuild) {
    Write-Error @"
MSBuild not found. Please install:
1. Visual Studio 2022 (Community or higher)
2. "Desktop development with C++" workload
3. Windows Driver Kit (WDK) for Windows 11

Download WDK: https://learn.microsoft.com/en-us/windows-hardware/drivers/download-the-wdk
"@
    exit 1
}

Write-Host "Using MSBuild: $msbuild" -ForegroundColor Gray

# Check for WDK
$wdkRoot = "${env:ProgramFiles(x86)}\Windows Kits\10"
if (-not (Test-Path "$wdkRoot\Include")) {
    Write-Error "Windows Driver Kit not found at $wdkRoot. Install WDK first."
    exit 1
}

# ── Check for .vcxproj ─────────────────────────────────────────

if (-not (Test-Path $projectFile)) {
    Write-Host "No .vcxproj found. You need to create the Visual Studio project." -ForegroundColor Yellow
    Write-Host ""
    Write-Host "Quick setup:" -ForegroundColor Cyan
    Write-Host "1. Open Visual Studio"
    Write-Host "2. Create new project → 'Kernel Mode Driver, Empty (KMDF)'"
    Write-Host "3. Add existing source files from driver/windows/src/"
    Write-Host "4. Save the project as driver/windows/ghostcom.vcxproj"
    Write-Host ""
    Write-Host "Or use the EWDK (Enterprise WDK) standalone build environment."
    exit 1
}

# ── Build ──────────────────────────────────────────────────────

Write-Host "Building driver..." -ForegroundColor Green

$buildDir = Join-Path $driverDir "build\$Platform\$Configuration"
New-Item -ItemType Directory -Path $buildDir -Force | Out-Null

# Trailing backslash before the closing quote escapes it, so the next
# argument gets swallowed into OutDir. Use a doubled backslash or pass
# without a trailing slash. MSBuild adds the separator itself.
& $msbuild $projectFile `
    /p:Configuration=$Configuration `
    /p:Platform=$Platform `
    "/p:OutDir=$buildDir\\" `
    /v:minimal

if ($LASTEXITCODE -ne 0) {
    Write-Error "Build failed."
    exit 1
}

Write-Host ""
Write-Host "Build succeeded! Output: $buildDir" -ForegroundColor Green

# ── Copy INFs ──────────────────────────────────────────────────
#
# ALL of them, not just ghostcom.inf. ghostcom-port.inf installs the
# enumerated COM port PDOs, and Inf2Cat below catalogues every INF it
# finds in the output directory — so copying only one produced a
# package that silently lacked the port INF and its catalog. That went
# unnoticed for a while because stale copies from earlier builds were
# sitting in the output directory; it only shows up after a clean.

$infs = @(Get-ChildItem -Path $driverDir -Filter "*.inf" -File)
if ($infs.Count -eq 0) {
    Write-Warning "No INF files found in $driverDir."
} else {
    foreach ($inf in $infs) {
        Copy-Item $inf.FullName $buildDir -Force
    }
    Write-Host "Copied $($infs.Count) INF file(s) to output directory: $(($infs.Name) -join ', ')"
}

# ── Stamp DriverVer ────────────────────────────────────────────
#
# Windows keeps the installed driver when a new package has the same
# DriverVer, so a rebuild was silently not picked up until someone edited
# the INF. Stamp the copies in the output directory: today's date, and the
# source INF's version with its fourth part replaced by the time of day in
# 2-second steps (it must fit in 16 bits). UTC, because Inf2Cat rejects a
# date in the future.

$stampinf = Join-Path $wdkRoot "bin\10.0.26100.0\x64\stampinf.exe"
if (-not (Test-Path $stampinf)) {
    throw "stampinf.exe not found at $stampinf. Install the WDK 10.0.26100 tools."
}
$utc = [DateTime]::UtcNow
$stampDate = $utc.ToString('MM/dd/yyyy', [Globalization.CultureInfo]::InvariantCulture)
$stampBuild = [int][Math]::Floor($utc.TimeOfDay.TotalSeconds / 2)
foreach ($inf in $infs) {
    $built = Join-Path $buildDir $inf.Name
    if ((Get-Content $built -Raw) -notmatch '(?m)^DriverVer\s*=\s*[\d/]+,(\d+\.\d+\.\d+)\.\d+') {
        throw "$($inf.Name) has no 'DriverVer = date,a.b.c.d' line to stamp."
    }
    $version = "$($Matches[1]).$stampBuild"
    & $stampinf -f $built -d $stampDate -v $version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "stampinf failed on $built (exit $LASTEXITCODE)." }
    Write-Host "Stamped $($inf.Name): DriverVer = $stampDate,$version"
}

# ── Self-sign for testing ─────────────────────────────────────
#
# Signing is on by default - an unsigned .sys will not load on a
# test-signing-enabled machine (you'll get CM_PROB_UNSIGNED_DRIVER
# when PnP tries to bind the device). Pass -NoSign to skip.

if (-not $NoSign) {
    Write-Host ""
    Write-Host "Self-signing driver for test mode..." -ForegroundColor Yellow

    $certName = "GhostCOMTestCert"
    $sysPath = Join-Path $buildDir "ghostcom.sys"

    # Create a self-signed certificate if one doesn't exist.
    $cert = Get-ChildItem Cert:\CurrentUser\My |
            Where-Object { $_.Subject -eq "CN=$certName" } |
            Select-Object -First 1

    if (-not $cert) {
        Write-Host "Creating self-signed test certificate..."
        $cert = New-SelfSignedCertificate `
            -CertStoreLocation Cert:\CurrentUser\My `
            -Subject "CN=$certName" `
            -Type CodeSigningCert `
            -KeyExportPolicy Exportable

        # Trust the cert
        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store(
            "TrustedPublisher", "LocalMachine")
        $store.Open("ReadWrite")
        $store.Add($cert)
        $store.Close()

        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store(
            "Root", "LocalMachine")
        $store.Open("ReadWrite")
        $store.Add($cert)
        $store.Close()
    }

    # Sign the driver
    $signtool = Get-ChildItem "$wdkRoot\bin" -Recurse -Filter "signtool.exe" |
                Where-Object { $_.FullName -match "x64" } |
                Select-Object -First 1 -ExpandProperty FullName

    if ($signtool) {
        & $signtool sign /fd SHA256 /a /s My /n $certName $sysPath
        if ($LASTEXITCODE -eq 0) {
            Write-Host "Driver signed successfully." -ForegroundColor Green
        } else {
            Write-Warning "Signing failed. You may need to sign manually."
        }

        # Create catalog
        $inf2cat = Get-ChildItem "$wdkRoot\bin" -Recurse -Filter "Inf2Cat.exe" |
                   Select-Object -First 1 -ExpandProperty FullName
        if ($inf2cat) {
            # Inf2Cat has no generic "10_ARM64" — the ARM64 entries are
            # per-release. 10_RS3_ARM64 is the earliest, and it matches
            # the INF's own [Standard.NTarm64.10.0...16299] decoration
            # (16299 == RS3). Run `Inf2Cat /?` for the full OS list.
            $inf2catOs = switch ($Platform) {
                "x64"   { "10_X64" }
                "ARM64" { "10_RS3_ARM64" }
                default { throw "No Inf2Cat /os mapping for platform '$Platform'" }
            }
            Write-Host "Generating catalog for $Platform (/os:$inf2catOs)..."
            & $inf2cat /driver:$buildDir /os:$inf2catOs

            # Sign EVERY catalog Inf2Cat produced, not just ghostcom.cat.
            # One catalog is generated per INF, so ghostcom-port.cat was
            # being emitted and then left unsigned — which defeats the
            # point of having it.
            $cats = @(Get-ChildItem -Path $buildDir -Filter "*.cat" -File)
            if ($cats.Count -eq 0) {
                Write-Warning "Inf2Cat produced no catalogs."
            }
            foreach ($cat in $cats) {
                & $signtool sign /fd SHA256 /a /s My /n $certName $cat.FullName
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning "Failed to sign $($cat.Name)."
                }
            }
        }
    } else {
        Write-Warning "signtool.exe not found. Cannot sign driver."
    }
}

Write-Host ""
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "  Install: bun run install:driver"
Write-Host "  Test:    sc query GhostCOM"
