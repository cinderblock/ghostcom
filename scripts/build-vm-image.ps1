#Requires -RunAsAdministrator
#Requires -Version 5.1
<#
.SYNOPSIS
    Build a golden Windows VHDX for driver testing, fully unattended.

.DESCRIPTION
    Produces a bootable Gen2 (UEFI/GPT) VHDX from a Windows installation
    ISO without ever running Windows Setup. The image applies the WIM
    directly with DISM, so there is no GUI to drive, no TPM/CPU
    compatibility check to satisfy, and no OOBE to click through.

    Run this ONCE per Windows build. Then use new-test-vm.ps1, which
    creates throwaway VMs as differencing disks off this image in about
    a second each. Do not boot the golden image itself - a differencing
    child is invalidated if its parent changes, so this script marks the
    finished VHDX read-only.

    Test signing is baked into the image's BCD store offline, so the VM
    boots test-signing-enabled on first start with no guest reboot. You
    still need Secure Boot off on the VM firmware; new-test-vm.ps1 does
    that.

    Why this exists rather than downloading Microsoft's prebuilt VM:
    the "Windows 11 development environment" VHDs were pulled in October
    2024 and the download page now redirects to generic docs. Building
    from an Enterprise Evaluation ISO also avoids their 90-day expiry
    and the Visual Studio payload we do not want.

.PARAMETER IsoPath
    Windows installation ISO. If omitted, searches -IsoSearchPath for a
    Windows 11 Enterprise Evaluation ISO and picks the newest build.

.PARAMETER IsoSearchPath
    Directories to search when -IsoPath is omitted. Defaults to the
    current drive's likely spots plus any fixed/network drive roots.

.PARAMETER OutputPath
    Destination VHDX. Defaults to <ImageRoot>\ghostcom-base-<build>.vhdx
    where ImageRoot is the Hyper-V host's configured virtual hard disk
    path.

.PARAMETER Edition
    Image name inside the WIM, e.g. "Windows 11 Enterprise Evaluation".
    Use -ListEditions to see what a given ISO offers.

.PARAMETER ListEditions
    Print the editions available in the ISO and exit without building.

.PARAMETER SizeGB
    Virtual disk size. Dynamic, so this is a ceiling, not an allocation.

.PARAMETER AdminUser
.PARAMETER AdminPassword
    Local administrator baked into the image. These are the credentials
    new-test-vm.ps1 and deploy scripts use for PowerShell Direct, which
    runs over VMBus and needs no networking in the guest.

.PARAMETER Force
    Overwrite OutputPath if it already exists.

.EXAMPLE
    .\build-vm-image.ps1 -ListEditions -IsoPath D:\win11.iso

.EXAMPLE
    .\build-vm-image.ps1
    Auto-discovers an ISO, writes the golden image, prints the path.
#>

[CmdletBinding()]
param(
    [string]$IsoPath,

    [string[]]$IsoSearchPath,

    [string]$OutputPath,

    [string]$Edition = 'Windows 11 Enterprise Evaluation',

    [switch]$ListEditions,

    [ValidateRange(24, 2048)]
    [int]$SizeGB = 64,

    [string]$AdminUser = 'gcom',

    [string]$AdminPassword = 'GhostCOM!23',

    [switch]$Force,

    # Suppress the on-screen explanation of the temporary drive letters.
    # Useful for unattended/CI runs where nobody is watching a desktop.
    [switch]$NoNotice
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

Write-Host 'GhostCOM golden image build' -ForegroundColor Cyan
Write-Host '===========================' -ForegroundColor Cyan

# Everything that must be undone on the way out, successful or not.
# Mounted ISOs and VHDXs survive a failed script and then block the
# next run with sharing violations, so cleanup is in a finally block.
$script:MountedIso = $null
$script:MountedVhd = $null
$script:NoticeProc = $null

# ── Explain the disappearing drive letters ─────────────────────
#
# Mounting the ISO and the new VHDX's partitions makes two or three
# drive letters appear in Explorer and then vanish minutes later. That
# looks indistinguishable from malware or a failing disk if you are not
# expecting it, so say so on screen rather than only in this console.
#
# Separate process on purpose: a WinForms message loop in-line would
# block the build. -ParentPid lets it close itself if this script dies
# without reaching its finally block.
function Show-DriveNotice {
    param([string]$Iso, [string]$Vhdx)

    if ($NoNotice) { return }
    $notice = Join-Path $PSScriptRoot 'show-drive-notice.ps1'
    if (-not (Test-Path -LiteralPath $notice)) { return }

    $argList = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$notice`"",
        '-ParentPid', $PID,
        '-Activity', '"Building a Windows test image for GhostCOM driver work"'
    )
    if ($Iso)  { $argList += @('-IsoPath',  "`"$Iso`"") }
    if ($Vhdx) { $argList += @('-VhdxPath', "`"$Vhdx`"") }

    try {
        $script:NoticeProc = Start-Process -FilePath 'powershell.exe' -PassThru `
            -WindowStyle Hidden -ArgumentList $argList
    } catch {
        Write-Verbose "Could not show the drive notice: $($_.Exception.Message)"
    }
}

function Close-DriveNotice {
    if ($script:NoticeProc -and -not $script:NoticeProc.HasExited) {
        try { $script:NoticeProc.Kill() } catch { }
    }
    $script:NoticeProc = $null
}

function Dismount-Everything {
    if ($script:MountedVhd) {
        Write-Host '  Dismounting VHDX...' -ForegroundColor DarkGray
        try { Dismount-VHD -Path $script:MountedVhd -ErrorAction Stop } catch {
            Write-Warning "Could not dismount VHDX '$script:MountedVhd': $($_.Exception.Message)"
        }
        $script:MountedVhd = $null
    }
    if ($script:MountedIso) {
        Write-Host '  Dismounting ISO...' -ForegroundColor DarkGray
        try { Dismount-DiskImage -ImagePath $script:MountedIso -ErrorAction Stop | Out-Null } catch {
            Write-Warning "Could not dismount ISO '$script:MountedIso': $($_.Exception.Message)"
        }
        $script:MountedIso = $null
    }
}

# ── Locate an ISO ──────────────────────────────────────────────
#
# Kept generous and overridable rather than hardcoding this
# workstation's drive letters — this repo is expected to move to a
# different machine, where P:\ and S:\ will not mean anything.

function Find-WindowsIso {
    param([string[]]$SearchPath)

    if (-not $SearchPath -or $SearchPath.Count -eq 0) {
        $roots = @(
            (Join-Path $env:USERPROFILE 'Downloads'),
            (Join-Path $env:USERPROFILE 'Desktop'),
            'C:\ISOs'
        )
        # Plus the root of every fixed and network drive, which is where
        # a media library is likely to live on whatever host this lands on.
        $roots += (Get-PSDrive -PSProvider FileSystem |
                   Where-Object { $_.Free -ne $null -and $_.Name.Length -eq 1 } |
                   ForEach-Object { "$($_.Name):\" })
        $SearchPath = $roots | Where-Object { Test-Path $_ } | Select-Object -Unique
    }

    Write-Host "Searching for a Windows ISO in: $($SearchPath -join ', ')" -ForegroundColor Gray

    $candidates = foreach ($root in $SearchPath) {
        Get-ChildItem -LiteralPath $root -Filter '*.iso' -File -Recurse -Depth 3 `
                      -ErrorAction SilentlyContinue -Force
    }

    # Prefer Enterprise Evaluation client media, newest build first. The
    # build number is the leading digits of the MS media filename
    # (e.g. 26100.1742.240906-...), so sorting on it picks the newest.
    $ranked = $candidates |
        Where-Object { $_.Name -match 'CLIENT.*EVAL|Win.*11|Windows.*11' } |
        Sort-Object -Property @{
            Expression = { if ($_.Name -match '^(\d{5,})\.') { [int]$Matches[1] } else { 0 } }
            Descending = $true
        }

    return $ranked | Select-Object -First 1 -ExpandProperty FullName
}

if (-not $IsoPath) {
    $IsoPath = Find-WindowsIso -SearchPath $IsoSearchPath
    if (-not $IsoPath) {
        throw 'No Windows ISO found. Pass -IsoPath explicitly, or -IsoSearchPath to widen the search.'
    }
    Write-Host "Found ISO: $IsoPath" -ForegroundColor Green
}

if (-not (Test-Path -LiteralPath $IsoPath)) {
    throw "ISO not found: $IsoPath"
}

try {
    # Up before the first mount, so the window is already on screen when
    # the first unexplained drive letter appears. The VHDX path is not
    # known yet (it depends on the build number read out of the WIM), but
    # its partitions mount after this window opens, so its own
    # appeared-since-startup detection picks them up.
    Show-DriveNotice -Iso $IsoPath

    # ── Mount the ISO and find the install image ───────────────
    Write-Host "Mounting $IsoPath ..."
    $img = Mount-DiskImage -ImagePath $IsoPath -PassThru -StorageType ISO
    $script:MountedIso = $IsoPath
    # The volume can take a moment to surface after Mount-DiskImage.
    $isoDrive = $null
    foreach ($attempt in 1..20) {
        $isoDrive = ($img | Get-Volume).DriveLetter
        if ($isoDrive) { break }
        Start-Sleep -Milliseconds 250
        $img = Get-DiskImage -ImagePath $IsoPath
    }
    if (-not $isoDrive) { throw "ISO mounted but no drive letter appeared: $IsoPath" }
    Write-Host "  Mounted at ${isoDrive}:" -ForegroundColor Gray

    # Eval media ships install.wim; some retail media ships install.esd.
    # Expand-WindowsImage reads both, so just take whichever is present.
    $wim = @("${isoDrive}:\sources\install.wim", "${isoDrive}:\sources\install.esd") |
           Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $wim) {
        throw "No sources\install.wim or install.esd on $IsoPath - is this Windows installation media?"
    }
    Write-Host "  Install image: $wim" -ForegroundColor Gray

    $editions = Get-WindowsImage -ImagePath $wim

    if ($ListEditions) {
        Write-Host ''
        Write-Host "Editions available in $IsoPath :" -ForegroundColor Cyan
        $editions | Select-Object ImageIndex, ImageName | Format-Table -AutoSize
        return
    }

    $target = $editions | Where-Object { $_.ImageName -eq $Edition } | Select-Object -First 1
    if (-not $target) {
        Write-Host ''
        Write-Host "Edition '$Edition' not in this ISO. Available:" -ForegroundColor Yellow
        $editions | Select-Object ImageIndex, ImageName | Format-Table -AutoSize
        throw "Edition '$Edition' not found. Re-run with -Edition set to one of the above."
    }
    Write-Host "  Edition: $($target.ImageName) (index $($target.ImageIndex))" -ForegroundColor Gray

    # ── Decide where the image goes ────────────────────────────
    if (-not $OutputPath) {
        $imageRoot = $null
        try { $imageRoot = (Get-VMHost -ErrorAction Stop).VirtualHardDiskPath } catch { }
        if (-not $imageRoot) {
            $imageRoot = Join-Path $env:PUBLIC 'Documents\Hyper-V\Virtual Hard Disks'
        }
        if (-not (Test-Path $imageRoot)) {
            New-Item -ItemType Directory -Path $imageRoot -Force | Out-Null
        }
        # Tag the filename with the actual OS build so multiple golden
        # images can coexist and new-test-vm.ps1 can pick the newest.
        #
        # The build number only exists on the per-index detail object.
        # Get-WindowsImage without -Index returns a summary that has
        # ImageIndex/ImageName and nothing else, so asking it for
        # .Version is a StrictMode error.
        $buildTag = $null
        try {
            $detail = Get-WindowsImage -ImagePath $wim -Index $target.ImageIndex -ErrorAction Stop
            if ($detail.PSObject.Properties['Version'] -and $detail.Version) {
                $buildTag = [string]$detail.Version
                # Depending on the DISM version, .Version may already be
                # the full four-part number (10.0.26100.1742) or just
                # three parts. Only append SPBuild when it is not already
                # the last component, or the tag reads ...1742.1742.
                if ($detail.PSObject.Properties['SPBuild'] -and $detail.SPBuild -and
                    $buildTag -notmatch "\.$([regex]::Escape([string]$detail.SPBuild))$") {
                    $buildTag = "$buildTag.$($detail.SPBuild)"
                }
            }
        } catch {
            Write-Warning "Could not read image detail for a version tag: $($_.Exception.Message)"
        }
        # Fall back to the build number Microsoft puts at the front of
        # its media filenames (e.g. 26100.1742.240906-...).
        if (-not $buildTag) {
            $isoName = Split-Path -Leaf $IsoPath
            if ($isoName -match '^(\d{5,}(?:\.\d+)?)') { $buildTag = $Matches[1] }
        }
        if (-not $buildTag) { $buildTag = 'unknown' }

        $OutputPath = Join-Path $imageRoot "ghostcom-base-$buildTag.vhdx"
    }

    if (Test-Path -LiteralPath $OutputPath) {
        if (-not $Force) {
            throw "Output already exists: $OutputPath  (pass -Force to overwrite)"
        }
        Write-Host "Removing existing $OutputPath" -ForegroundColor Yellow
        Set-ItemProperty -LiteralPath $OutputPath -Name IsReadOnly -Value $false -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $OutputPath -Force
    }

    # ── Create and partition the VHDX ──────────────────────────
    Write-Host "Creating ${SizeGB}GB dynamic VHDX at $OutputPath ..."
    New-VHD -Path $OutputPath -SizeBytes ($SizeGB * 1GB) -Dynamic | Out-Null

    Write-Host 'Partitioning (GPT: EFI + MSR + Windows)...'
    $disk = Mount-VHD -Path $OutputPath -Passthru | Get-Disk
    $script:MountedVhd = $OutputPath
    Initialize-Disk -Number $disk.Number -PartitionStyle GPT -Confirm:$false | Out-Null

    # GUIDs are the standard GPT partition types. Spelling them out
    # rather than using -GptType shorthands keeps this working on the
    # older PowerShell versions likely present on a fresh host.
    #
    # No MSR is created here: Initialize-Disk -PartitionStyle GPT
    # already lays down a 16 MB Microsoft Reserved partition. Creating
    # another produced a disk with two Reserved partitions (16 MB and
    # 128 MB), which boots fine but is not the standard layout.
    $efi = New-Partition -DiskNumber $disk.Number -Size 512MB `
               -GptType '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}' -AssignDriveLetter
    $win = New-Partition -DiskNumber $disk.Number -UseMaximumSize `
               -GptType '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}' -AssignDriveLetter

    Format-Volume -Partition $efi -FileSystem FAT32 -NewFileSystemLabel 'System' -Confirm:$false | Out-Null
    Format-Volume -Partition $win -FileSystem NTFS  -NewFileSystemLabel 'Windows' -Confirm:$false | Out-Null

    $sysDrive = "$($efi.DriveLetter):"
    $osDrive  = "$($win.DriveLetter):"
    Write-Host "  EFI=$sysDrive  Windows=$osDrive" -ForegroundColor Gray

    # ── Apply the image ────────────────────────────────────────
    Write-Host "Applying $($target.ImageName) - this is the slow part (several minutes)..." -ForegroundColor Yellow
    Expand-WindowsImage -ImagePath $wim -Index $target.ImageIndex -ApplyPath "$osDrive\" | Out-Null
    Write-Host '  Image applied.' -ForegroundColor Green

    # ── Unattend: skip OOBE, create the admin, autologon ───────
    #
    # Placed at Windows\Panther\unattend.xml, which Windows picks up on
    # first boot. HideOnlineAccountScreens plus a defined LocalAccount is
    # what keeps Windows 11 from demanding a Microsoft account.
    Write-Host 'Writing unattend.xml...'
    $pantherDir = Join-Path $osDrive 'Windows\Panther'
    New-Item -ItemType Directory -Path $pantherDir -Force | Out-Null

    $xmlEscapedPassword = [System.Security.SecurityElement]::Escape($AdminPassword)
    $xmlEscapedUser     = [System.Security.SecurityElement]::Escape($AdminUser)

    $unattend = @"
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend"
          xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
  <settings pass="specialize">
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64"
               publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <ComputerName>GHOSTCOM-TEST</ComputerName>
    </component>
    <component name="Microsoft-Windows-TerminalServices-LocalSessionManager"
               processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35"
               language="neutral" versionScope="nonSxS">
      <fDenyTSConnections>false</fDenyTSConnections>
    </component>
  </settings>
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-International-Core" processorArchitecture="amd64"
               publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <InputLocale>en-US</InputLocale>
      <SystemLocale>en-US</SystemLocale>
      <UILanguage>en-US</UILanguage>
      <UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64"
               publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <NetworkLocation>Work</NetworkLocation>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Name>$xmlEscapedUser</Name>
            <DisplayName>$xmlEscapedUser</DisplayName>
            <Group>Administrators</Group>
            <Password>
              <Value>$xmlEscapedPassword</Value>
              <PlainText>true</PlainText>
            </Password>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
      <AutoLogon>
        <Enabled>true</Enabled>
        <Username>$xmlEscapedUser</Username>
        <LogonCount>2147483647</LogonCount>
        <Password>
          <Value>$xmlEscapedPassword</Value>
          <PlainText>true</PlainText>
        </Password>
      </AutoLogon>
      <FirstLogonCommands>
        <SynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Description>Disable hibernation to reclaim disk</Description>
          <CommandLine>powercfg.exe /hibernate off</CommandLine>
        </SynchronousCommand>
        <SynchronousCommand wcm:action="add">
          <Order>2</Order>
          <Description>Never sleep or blank the display</Description>
          <CommandLine>powercfg.exe -change -standby-timeout-ac 0</CommandLine>
        </SynchronousCommand>
        <SynchronousCommand wcm:action="add">
          <Order>3</Order>
          <Description>Allow local scripts</Description>
          <CommandLine>powershell.exe -NoProfile -Command "Set-ExecutionPolicy RemoteSigned -Force"</CommandLine>
        </SynchronousCommand>
        <SynchronousCommand wcm:action="add">
          <Order>4</Order>
          <Description>Mark image provisioned</Description>
          <CommandLine>cmd.exe /c echo provisioned &gt; C:\ghostcom-image-ready.txt</CommandLine>
        </SynchronousCommand>
      </FirstLogonCommands>
    </component>
  </settings>
</unattend>
"@

    # UTF8 without BOM — Windows Setup rejects a BOM here.
    [System.IO.File]::WriteAllText(
        (Join-Path $pantherDir 'unattend.xml'),
        $unattend,
        (New-Object System.Text.UTF8Encoding($false)))

    # ── Make it bootable ───────────────────────────────────────
    #
    # Use the HOST's bcdboot, not the applied image's. Running
    # <image>\Windows\System32\bcdboot.exe against the offline image
    # fails with 0xC0E90002 and prints nothing at all - it needs a
    # servicing stack it cannot resolve when invoked that way. The host
    # copy handles offline targets by design and returns "Boot files
    # successfully created."
    #
    # The image copy is kept as a fallback for the one case where the
    # host's would be wrong: a host older than the image it is
    # servicing.
    Write-Host 'Running bcdboot (UEFI)...'
    $hostBcdboot  = Join-Path $env:SystemRoot 'System32\bcdboot.exe'
    $imageBcdboot = Join-Path $osDrive 'Windows\System32\bcdboot.exe'

    $bcdbootOut = & $hostBcdboot "$osDrive\Windows" /s $sysDrive /f UEFI 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) {
        Write-Warning ("Host bcdboot failed (0x{0:X8}); retrying with the image's own copy." -f `
                       ([int64]4294967296 + $LASTEXITCODE))
        $bcdbootOut = & $imageBcdboot "$osDrive\Windows" /s $sysDrive /f UEFI 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) {
            throw ("bcdboot failed with both host and image copies (0x{0:X8}): {1}" -f `
                   ([int64]4294967296 + $LASTEXITCODE), $bcdbootOut.Trim())
        }
    }
    Write-Host "  $($bcdbootOut.Trim())" -ForegroundColor Gray

    # ── Bake test signing into the offline BCD ─────────────────
    #
    # Doing this here rather than in the guest means the VM is
    # test-signing-enabled on its very first boot, with no extra reboot
    # in the provisioning path. Secure Boot must still be off on the VM
    # firmware for it to take effect — new-test-vm.ps1 handles that.
    Write-Host 'Enabling test signing in the image BCD...'
    $bcdStore = Join-Path $sysDrive 'EFI\Microsoft\Boot\BCD'
    $bcdOut = & bcdedit.exe /store $bcdStore /set '{default}' testsigning on 2>&1
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Could not set testsigning offline ($LASTEXITCODE): $bcdOut"
        Write-Warning "Run 'bcdedit /set testsigning on' inside the guest instead."
    } else {
        Write-Host '  testsigning=on' -ForegroundColor Green
    }
}
finally {
    Dismount-Everything
    # After the dismounts, so the window's live list is empty rather
    # than stale for the moment before it goes.
    Close-DriveNotice
}

# ── Protect the golden image ───────────────────────────────────
#
# Differencing children are invalidated if the parent's contents or
# timestamp change, so the base must never be booted or edited. Read-only
# is the cheapest way to make that mistake fail loudly.
Set-ItemProperty -LiteralPath $OutputPath -Name IsReadOnly -Value $true

$finalSize = [math]::Round((Get-Item -LiteralPath $OutputPath).Length / 1GB, 2)

Write-Host ''
Write-Host 'Golden image ready.' -ForegroundColor Green
Write-Host "  Path:  $OutputPath"
Write-Host "  Size:  $finalSize GB on disk (dynamic, ${SizeGB}GB max)"
Write-Host "  Login: $AdminUser / $AdminPassword"
Write-Host '  Flags: testsigning=on, autologon, OOBE skipped, marked read-only'
Write-Host ''
Write-Host 'Create a throwaway VM from it (about a second):' -ForegroundColor Cyan
Write-Host '  .\scripts\new-test-vm.ps1'
