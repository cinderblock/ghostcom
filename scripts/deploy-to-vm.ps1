#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    Build the GhostCOM driver and install it into the test VM.

.DESCRIPTION
    Host side: builds and test-signs the driver, then exports the public
    half of the signing certificate.

    Guest side: trusts that certificate, then runs the repo's own
    install-driver.ps1 / create-root-device.ps1 inside the VM. Those
    scripts are copied in and executed there rather than reimplemented,
    so the guest install path is exactly the one used on a real machine
    - including its pnputil handling and its devcon-free SetupAPI
    bootstrap for creating the Root\GhostCOM devnode.

    Everything moves over PowerShell Direct (VMBus): no guest
    networking, no WinRM, no SMB share. Files go via Copy-Item
    -ToSession on a PSSession opened with -VMName.

    Nothing here can wedge the host - that is the entire point of doing
    driver work in a throwaway VM. If the guest bugchecks, roll back:

        Restore-VMSnapshot -VMName GhostCOM-Test -Name clean -Confirm:$false

.PARAMETER VMName
    Target VM. Must be running. Default: GhostCOM-Test.

.PARAMETER Configuration
.PARAMETER Platform
    Passed through to build-driver.ps1.

.PARAMETER SkipBuild
    Deploy whatever is already in the build output directory.

.PARAMETER Checkpoint
    Take a checkpoint before installing, so a bad driver is one
    Restore-VMSnapshot away from gone.

.PARAMETER AdminUser
.PARAMETER AdminPassword
    Guest credentials. Must match what build-vm-image.ps1 baked in.

.EXAMPLE
    .\deploy-to-vm.ps1
    Build, sign, copy, install, verify.

.EXAMPLE
    .\deploy-to-vm.ps1 -SkipBuild -Checkpoint
    Reinstall the existing binary, snapshotting first.
#>

[CmdletBinding()]
param(
    [string]$VMName = 'GhostCOM-Test',

    [ValidateSet('Debug', 'Release')]
    [string]$Configuration = 'Release',

    [ValidateSet('x64', 'ARM64')]
    [string]$Platform = 'x64',

    [switch]$SkipBuild,

    [switch]$Checkpoint,

    [string]$AdminUser = 'gcom',

    [string]$AdminPassword = 'GhostCOM!23',

    [string]$CertName = 'GhostCOMTestCert'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'vm-guard.ps1')
Enter-GcomVmLock -VMName $VMName -Activity 'deploy-to-vm'

# $PSScriptRoot is <repo>/scripts, so one Split-Path lands on the repo
# root. (This used to take the parent twice, which resolved above the
# repo and made every path below miss - see ATTEMPTS.md.)
$repoRoot  = Split-Path -Parent $PSScriptRoot
$buildDir  = Join-Path $repoRoot "driver\windows\build\$Platform\$Configuration"

Write-Host "GhostCOM deploy -> $VMName" -ForegroundColor Cyan
Write-Host '==========================' -ForegroundColor Cyan

# ── VM must be up ──────────────────────────────────────────────
$vm = Get-VM -Name $VMName -ErrorAction SilentlyContinue
if (-not $vm) {
    throw "VM '$VMName' does not exist. Create it with: .\scripts\new-test-vm.ps1"
}
if ($vm.State -ne 'Running') {
    throw "VM '$VMName' is $($vm.State). Start it with: Start-VM -Name '$VMName'"
}

# ── Build ──────────────────────────────────────────────────────
if (-not $SkipBuild) {
    Write-Host 'Building and signing driver...' -ForegroundColor Green
    # Delegate rather than reimplement: build-driver.ps1 owns MSBuild
    # discovery, the self-signed cert, Inf2Cat and catalog signing.
    #
    # Run it as a child process and judge it by THAT process's exit code.
    # Calling it with `&` and then testing $LASTEXITCODE is wrong:
    # build-driver.ps1 is a PowerShell script, not a native executable,
    # so $LASTEXITCODE still holds whatever the last native command
    # inside it happened to set -- likely signtool or Inf2Cat. That
    # reports failure for a build that succeeded, and success for a
    # build that failed before running any native tool.
    $buildScript = Join-Path $PSScriptRoot 'build-driver.ps1'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $buildScript `
        -Configuration $Configuration -Platform $Platform
    if ($LASTEXITCODE -ne 0) { throw "build-driver.ps1 failed (exit $LASTEXITCODE)." }
}

# ── Collect the package ────────────────────────────────────────
#
# The .cat files matter as much as the .sys: without a signed catalog
# PnP rejects the package with CM_PROB_UNSIGNED_DRIVER even in test
# signing mode.
$required = @('ghostcom.sys', 'ghostcom.inf')
$optional = @('ghostcom-port.inf', 'ghostcom.cat', 'ghostcom-port.cat')

foreach ($f in $required) {
    if (-not (Test-Path (Join-Path $buildDir $f))) {
        throw "Missing $f in $buildDir. Build first (drop -SkipBuild)."
    }
}

$payload = @()
foreach ($f in ($required + $optional)) {
    $p = Join-Path $buildDir $f
    if (Test-Path $p) { $payload += (Get-Item $p) }
}
Write-Host "Package: $(($payload | ForEach-Object { $_.Name }) -join ', ')" -ForegroundColor Gray

$sys = Get-Item (Join-Path $buildDir 'ghostcom.sys')
Write-Host ("  ghostcom.sys {0:N0} bytes, built {1:yyyy-MM-dd HH:mm:ss}" -f $sys.Length, $sys.LastWriteTime) -ForegroundColor Gray

# ── Export the signing certificate ─────────────────────────────
$cert = Get-ChildItem Cert:\CurrentUser\My |
        Where-Object { $_.Subject -eq "CN=$CertName" } |
        Select-Object -First 1
if (-not $cert) {
    throw "Signing certificate 'CN=$CertName' not found in Cert:\CurrentUser\My. Run build-driver.ps1 (without -NoSign) to create it."
}
$cerPath = Join-Path $env:TEMP "$CertName.cer"
Export-Certificate -Cert $cert -FilePath $cerPath -Type CERT | Out-Null
Write-Host "Certificate: CN=$CertName (thumbprint $($cert.Thumbprint))" -ForegroundColor Gray

# ── Checkpoint ─────────────────────────────────────────────────
if ($Checkpoint) {
    $snap = "pre-deploy $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
    Write-Host "Checkpointing: $snap" -ForegroundColor Yellow
    Checkpoint-VM -Name $VMName -SnapshotName $snap
}

# ── Open a PowerShell Direct session ───────────────────────────
$cred = New-Object System.Management.Automation.PSCredential(
    $AdminUser, (ConvertTo-SecureString $AdminPassword -AsPlainText -Force))

Write-Host 'Connecting over PowerShell Direct...'
$session = $null
for ($i = 0; $i -lt 12; $i++) {
    try { $session = New-PSSession -VMName $VMName -Credential $cred -ErrorAction Stop; break }
    catch { Start-Sleep -Seconds 5 }
}
if (-not $session) {
    throw "Could not open a PowerShell Direct session to '$VMName'. Is it finished booting? Check: vmconnect localhost '$VMName'"
}

try {
    $guestDir = 'C:\GhostCOM'

    Invoke-Command -Session $session -ScriptBlock {
        param($d)
        if (Test-Path $d) { Remove-Item "$d\*" -Recurse -Force -ErrorAction SilentlyContinue }
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    } -ArgumentList $guestDir

    Write-Host "Copying package to $guestDir in the guest..."
    foreach ($f in $payload) {
        Copy-Item -Path $f.FullName -Destination (Join-Path $guestDir $f.Name) -ToSession $session -Force
    }
    Copy-Item -Path $cerPath -Destination (Join-Path $guestDir "$CertName.cer") -ToSession $session -Force

    # The installer scripts run in the guest, so they have to go too.
    foreach ($s in @('install-driver.ps1', 'create-root-device.ps1', 'root-device.ps1')) {
        Copy-Item -Path (Join-Path $PSScriptRoot $s) -Destination (Join-Path $guestDir $s) -ToSession $session -Force
    }
    Write-Host '  Copied.' -ForegroundColor Gray

    # ── Trust the certificate in the guest ─────────────────────
    #
    # TrustedPublisher lets the signed catalog validate; Root makes the
    # self-signed chain terminate in a trusted authority. Both are
    # required - one alone still yields CM_PROB_UNSIGNED_DRIVER.
    #
    # Uses the X509Store API rather than Import-Certificate. The cmdlet
    # writes through the Cert: PSDrive, which fails here with
    # "Access is denied (0x80070005)" even though the PowerShell Direct
    # session is genuinely elevated (verified: token elevation high,
    # SeLoadDriverPrivilege held). The provider, not the privilege, is
    # the problem - the same class of Cert:-drive flakiness seen with
    # bun-spawned children. build-driver.ps1 already uses X509Store on
    # the host for the same reason.
    Write-Host 'Trusting the test certificate in the guest...'
    $certResult = Invoke-Command -Session $session -ScriptBlock {
        param($d, $name)
        $cer  = Join-Path $d "$name.cer"
        $x509 = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 $cer
        foreach ($storeName in @('TrustedPublisher', 'Root')) {
            $store = New-Object System.Security.Cryptography.X509Certificates.X509Store($storeName, 'LocalMachine')
            $store.Open('ReadWrite')
            $store.Add($x509)
            $store.Close()
        }
        # Read back through the same API to confirm it actually landed.
        $verify = New-Object System.Security.Cryptography.X509Certificates.X509Store('TrustedPublisher', 'LocalMachine')
        $verify.Open('ReadOnly')
        $found = $verify.Certificates | Where-Object { $_.Subject -eq "CN=$name" } | Select-Object -First 1
        $verify.Close()
        if ($found) { $found.Thumbprint } else { $null }
    } -ArgumentList $guestDir, $CertName

    if (-not $certResult) {
        throw 'Certificate did not land in the guest TrustedPublisher store.'
    }
    Write-Host "  Trusted (thumbprint $certResult)" -ForegroundColor Gray

    if ($certResult -ne $cert.Thumbprint) {
        Write-Warning "Guest thumbprint $certResult does not match host $($cert.Thumbprint)."
    }

    # ── Install ────────────────────────────────────────────────
    Write-Host 'Installing driver in the guest...' -ForegroundColor Green
    $install = Invoke-Command -Session $session -ScriptBlock {
        param($d)
        # Inherited 'Stop' would turn any stderr write from the guest
        # installer -- pnputil and devcon both use it for ordinary
        # notices -- into a terminating error, failing an install that
        # actually succeeded. The exit code below is the verdict.
        $ErrorActionPreference = 'Continue'
        Set-Location $d
        # Guest may not have a relaxed execution policy for file-based
        # scripts; -ExecutionPolicy Bypass on a child process is the
        # least invasive way around it.
        $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass `
                   -File (Join-Path $d 'install-driver.ps1') -DriverPath $d 2>&1 | Out-String
        [pscustomobject]@{ Output = $out; ExitCode = $LASTEXITCODE }
    } -ArgumentList $guestDir

    Write-Host $install.Output
    if ($install.ExitCode -ne 0) {
        throw "Guest install-driver.ps1 failed (exit $($install.ExitCode)). See output above."
    }

    # ── Verify ─────────────────────────────────────────────────
    Write-Host 'Verifying in the guest...' -ForegroundColor Green
    $verify = Invoke-Command -Session $session -ScriptBlock {
        # sc.exe returns non-zero and writes to stderr when the service
        # is absent -- which is a result this check needs to REPORT, not
        # a reason to abort before reporting it.
        $ErrorActionPreference = 'Continue'
        $svc = (& sc.exe query GhostCOM 2>&1 | Out-String).Trim()
        $dev = Get-PnpDevice -ErrorAction SilentlyContinue |
               Where-Object { $_.FriendlyName -match 'GhostCOM' } |
               Select-Object -First 1

        # Test-Path cannot see the device namespace - it applies
        # filesystem semantics and returns False for a perfectly healthy
        # \\.\GCOMControl. The only honest check is to open the thing.
        if (-not ('Win32CreateFile' -as [type])) {
            Add-Type -Namespace '' -Name 'Win32CreateFile' -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr CreateFileW(string path, uint access, uint share,
    IntPtr sec, uint disp, uint flags, IntPtr tmpl);
[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool CloseHandle(IntPtr h);
'@
        }
        # 0xC0000000 (GENERIC_READ|GENERIC_WRITE) cannot be written as a
        # literal here: PowerShell types it as Int32, making it negative,
        # and the negative will not widen to the UInt32 the P/Invoke
        # wants. Convert from the hex string instead.
        $GENERIC_RW    = [System.Convert]::ToUInt32('C0000000', 16)
        $OPEN_EXISTING = [uint32]3
        $h = [Win32CreateFile]::CreateFileW('\\.\GCOMControl', $GENERIC_RW, [uint32]0,
                 [IntPtr]::Zero, $OPEN_EXISTING, [uint32]0, [IntPtr]::Zero)
        # INVALID_HANDLE_VALUE is -1; compare as a number so this works
        # on the guest's Windows PowerShell 5.1 too.
        $ctrl = ($h.ToInt64() -ne -1)
        if ($ctrl) { [void][Win32CreateFile]::CloseHandle($h) }
        [pscustomobject]@{
            Service     = (($svc -split "`n" | Where-Object { $_ -match 'STATE' }) -join '').Trim()
            DeviceName  = if ($dev) { $dev.FriendlyName } else { '(none)' }
            DeviceState = if ($dev) { $dev.Status }       else { '(none)' }
            InstanceId  = if ($dev) { $dev.InstanceId }   else { '(none)' }
            ControlDev  = $ctrl
        }
    }
    $verify | Format-List

    # Throw, don't warn. A deploy that leaves the driver unloaded is a
    # failed deploy, and anything downstream -- a suite run especially --
    # would otherwise proceed against a guest with no driver and report
    # a wall of test failures instead of the one real cause.
    $healthy = ($verify.Service -match 'RUNNING') -and ($verify.DeviceState -eq 'OK')
    if (-not $healthy) {
        throw @"
Driver did not come up cleanly in '$VMName'.

  Service:      $($verify.Service)
  Device state: $($verify.DeviceState)
  Control dev:  $($verify.ControlDev)

Inspect with: vmconnect localhost '$VMName'
Roll back:    Restore-VMSnapshot -VMName '$VMName' -Name clean -Confirm:`$false
"@
    }
    Write-Host 'Driver is loaded and the device started.' -ForegroundColor Green
}
finally {
    if ($session) { Remove-PSSession $session -ErrorAction SilentlyContinue }
}

Write-Host ''
Write-Host 'Next:' -ForegroundColor Cyan
Write-Host "  Console:  vmconnect localhost '$VMName'"
Write-Host "  Roll back: Restore-VMSnapshot -VMName '$VMName' -Name clean -Confirm:`$false"
