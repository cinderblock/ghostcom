#Requires -Version 5.1
<#
.SYNOPSIS
    Always-on-top window explaining why drive letters appear and vanish.

.DESCRIPTION
    Building a Windows image means mounting an ISO and the partitions
    inside a new VHDX. Those show up in Explorer as ordinary drive
    letters for a few minutes and then disappear, which looks exactly
    like something malicious or broken if you do not know it is coming.

    This is the reassurance window. It is deliberately a separate
    process so it never blocks the build: the caller launches it,
    the build runs, and the caller kills it on the way out. It also
    watches -ParentPid, so if the build dies without cleaning up, the
    notice closes itself instead of hanging around forever.

    Nothing here touches disks. It only reads volume state to display.

.PARAMETER Activity
    One-line description of what is running, shown under the heading.

.PARAMETER IsoPath
    ISO being mounted, if any. Named in the "Watching" line and used to
    attribute its drive letter precisely.

.PARAMETER VhdxPath
    VHDX being built, if any. Its partitions are the other letters.

.PARAMETER ParentPid
    Process to watch. When it exits, this window closes.

.PARAMETER PollSeconds
    How often to re-read volume state.

.PARAMETER DemoMode
    Show a sample of what the list looks like mid-build, so the window
    can be reviewed without actually running an image build. Clearly
    marked as an example - it never invents a real drive letter.

.EXAMPLE
    .\show-drive-notice.ps1 -DemoMode
    Review the window without building anything.
#>

[CmdletBinding()]
param(
    [string]$Activity = 'Building a Windows test image for driver work',
    [string]$IsoPath,
    [string]$VhdxPath,
    [int]$ParentPid = 0,
    [int]$PollSeconds = 2,
    [switch]$DemoMode
)

$ErrorActionPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

# Volumes present before anything is mounted. Anything that shows up
# later is attributable to the build, which is what makes the live list
# trustworthy rather than just a claim.
$baseline = @(Get-Volume | Where-Object { $_.DriveLetter } |
              ForEach-Object { [string]$_.DriveLetter })

$form                 = New-Object System.Windows.Forms.Form
$form.Text            = 'Temporary drives - this is expected'
$form.ClientSize      = New-Object System.Drawing.Size(560, 470)
$form.StartPosition   = 'Manual'
$form.TopMost         = $true
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox     = $false
$form.MinimizeBox     = $true
$form.BackColor       = [System.Drawing.Color]::White

# Bottom-right, above the taskbar, so it does not land over whatever
# the user is actually doing.
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(
    ($wa.Right - $form.Width - 24), ($wa.Bottom - $form.Height - 24))

$fontH = New-Object System.Drawing.Font('Segoe UI', 13, [System.Drawing.FontStyle]::Bold)
$fontB = New-Object System.Drawing.Font('Segoe UI', 9.5)
$fontS = New-Object System.Drawing.Font('Segoe UI', 8.5)

$header           = New-Object System.Windows.Forms.Label
$header.Text      = 'Drive letters will come and go'
$header.Font      = $fontH
$header.ForeColor = [System.Drawing.Color]::FromArgb(0, 90, 158)
$header.Location  = New-Object System.Drawing.Point(20, 16)
$header.Size      = New-Object System.Drawing.Size(520, 28)
$form.Controls.Add($header)

$body          = New-Object System.Windows.Forms.Label
$body.Font     = $fontB
$body.Location = New-Object System.Drawing.Point(20, 46)
$body.Size     = New-Object System.Drawing.Size(520, 132)
$body.Text = @"
$Activity.

Installing Windows into a virtual disk means mounting things on this PC
for a few minutes. They appear in Explorer as ordinary drives:

   *  the Windows installation ISO, mounted read-only
   *  the two partitions inside the new virtual disk being built

They disappear on their own when the build finishes. Nothing on your
real drives is modified - the only thing written is one new .vhdx file.
"@
$form.Controls.Add($body)

# Naming the exact files being watched is what makes -IsoPath / -VhdxPath
# visibly do something even before anything is mounted. Without this the
# window looks identical with and without them, which is confusing.
$watching          = New-Object System.Windows.Forms.Label
$watching.Font     = $fontS
$watching.ForeColor= [System.Drawing.Color]::DimGray
$watching.Location = New-Object System.Drawing.Point(20, 180)
$watching.Size     = New-Object System.Drawing.Size(520, 32)
$watchLines = @()
if ($IsoPath)  { $watchLines += "Watching ISO:  $(Split-Path -Leaf $IsoPath)" }
if ($VhdxPath) { $watchLines += "Watching disk: $(Split-Path -Leaf $VhdxPath)" }
$watching.Text = ($watchLines -join "`r`n")
$form.Controls.Add($watching)

$liveLabel          = New-Object System.Windows.Forms.Label
$liveLabel.Font     = New-Object System.Drawing.Font('Segoe UI', 9, [System.Drawing.FontStyle]::Bold)
$liveLabel.Location = New-Object System.Drawing.Point(20, 216)
$liveLabel.Size     = New-Object System.Drawing.Size(520, 20)
$liveLabel.Text     = 'Temporary drives right now:'
$form.Controls.Add($liveLabel)

# A ListView rather than a read-only TextBox. The TextBox version was
# rewritten wholesale on every tick, which flickered and looked like an
# editable field. This is a proper list, double-buffered, and only
# touched when the contents actually change (see $lastKey below).
$list              = New-Object System.Windows.Forms.ListView
$list.View         = 'Details'
$list.FullRowSelect= $true
$list.MultiSelect  = $false
$list.HeaderStyle  = 'Nonclickable'
$list.GridLines    = $false
$list.Location     = New-Object System.Drawing.Point(20, 238)
$list.Size         = New-Object System.Drawing.Size(520, 132)
$list.Font         = $fontS
[void]$list.Columns.Add('Drive', 55)
[void]$list.Columns.Add('Volume', 130)
[void]$list.Columns.Add('What it is', 320)
$form.Controls.Add($list)

# ListView has no public DoubleBuffered setter; without this it still
# flickers on refresh even with change detection.
$dbProp = [System.Windows.Forms.Control].GetProperty(
    'DoubleBuffered',
    [System.Reflection.BindingFlags]::Instance -bor [System.Reflection.BindingFlags]::NonPublic)
if ($dbProp) { $dbProp.SetValue($list, $true, $null) }

$status           = New-Object System.Windows.Forms.Label
$status.Font      = $fontS
$status.ForeColor = [System.Drawing.Color]::DimGray
$status.Location  = New-Object System.Drawing.Point(20, 378)
$status.Size      = New-Object System.Drawing.Size(520, 32)
$form.Controls.Add($status)

$btn          = New-Object System.Windows.Forms.Button
$btn.Text     = 'Got it, hide this'
$btn.Font     = $fontB
$btn.Size     = New-Object System.Drawing.Size(150, 32)
$btn.Location = New-Object System.Drawing.Point(390, 420)
$btn.Add_Click({ $form.Close() })
$form.Controls.Add($btn)
$form.AcceptButton = $btn

# ── Live refresh ───────────────────────────────────────────────

function Get-TemporaryDrives {
    $rows = @()
    $seen = @()

    if ($DemoMode) {
        return @(
            @('E:', 'CENA_X64FREE',  'Windows installation ISO (read-only)   [example]'),
            @('F:', 'SYSTEM',        'boot partition inside the new virtual disk   [example]'),
            @('G:', 'Windows',       'Windows partition inside the new virtual disk   [example]')
        )
    }

    # Attribute by source where we can. Naming the exact ISO and VHDX
    # responsible is far more reassuring than "a drive appeared", and it
    # stays correct even if this window opens after the mounts already
    # happened - which a baseline snapshot cannot do.
    if ($IsoPath) {
        $di = Get-DiskImage -ImagePath $IsoPath -ErrorAction SilentlyContinue
        if ($di -and $di.Attached) {
            foreach ($v in ($di | Get-Volume | Where-Object { $_.DriveLetter })) {
                $rows += ,@("$($v.DriveLetter):", "$($v.FileSystemLabel)", 'Windows installation ISO (read-only)')
                $seen += [string]$v.DriveLetter
            }
        }
    }

    if ($VhdxPath) {
        $vhd = Get-VHD -Path $VhdxPath -ErrorAction SilentlyContinue
        if ($vhd -and $vhd.Attached -and $null -ne $vhd.DiskNumber) {
            foreach ($pt in (Get-Partition -DiskNumber $vhd.DiskNumber -ErrorAction SilentlyContinue)) {
                foreach ($v in ($pt | Get-Volume -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter })) {
                    $what = if ($v.FileSystem -eq 'FAT32') {
                        'boot partition inside the new virtual disk'
                    } else {
                        'Windows partition inside the new virtual disk'
                    }
                    $rows += ,@("$($v.DriveLetter):", "$($v.FileSystemLabel)", $what)
                    $seen += [string]$v.DriveLetter
                }
            }
        }
    }

    # Anything else that showed up after this window opened.
    foreach ($v in (Get-Volume | Where-Object { $_.DriveLetter })) {
        $letter = [string]$v.DriveLetter
        if ($baseline -contains $letter -or $seen -contains $letter) { continue }
        $what = if ($v.DriveType -eq 'CD-ROM') {
            'mounted disc image'
        } elseif ($v.FileSystem -eq 'FAT32') {
            'boot partition inside the new virtual disk'
        } else {
            'Windows partition inside the new virtual disk'
        }
        # ${letter} braces are required: "$letter:" parses as a
        # drive-qualified variable reference, not a letter plus a colon.
        $rows += ,@("${letter}:", "$($v.FileSystemLabel)", $what)
    }

    return $rows
}

$started  = Get-Date
$lastKey  = '~init~'
$lastSecs = -1

function Update-List {
    $rows = @(Get-TemporaryDrives)
    # Only touch the ListView when something actually changed. Redrawing
    # an unchanged list every tick is what made the old version flicker.
    $key = ($rows | ForEach-Object { $_ -join '|' }) -join ';'
    if ($key -eq $lastKey) { return }
    $script:lastKey = $key

    $list.BeginUpdate()
    $list.Items.Clear()
    if ($rows.Count -eq 0) {
        $it = New-Object System.Windows.Forms.ListViewItem('')
        [void]$it.SubItems.Add('')
        [void]$it.SubItems.Add('none yet - they appear here as the build mounts them')
        $it.ForeColor = [System.Drawing.Color]::Gray
        [void]$list.Items.Add($it)
    } else {
        foreach ($r in $rows) {
            $it = New-Object System.Windows.Forms.ListViewItem($r[0])
            [void]$it.SubItems.Add($r[1])
            [void]$it.SubItems.Add($r[2])
            [void]$list.Items.Add($it)
        }
    }
    $list.EndUpdate()
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 1000
$timer.Add_Tick({
    $elapsed = (Get-Date) - $started
    $secs = [int]$elapsed.TotalSeconds

    # Poll volumes on the requested cadence, not every second.
    if ($secs % [Math]::Max(1, $PollSeconds) -eq 0) { Update-List }

    if ($secs -ne $lastSecs) {
        $script:lastSecs = $secs
        $status.Text = 'Running for {0:mm\:ss}. This window closes by itself when the build finishes.' -f $elapsed
    }

    # If the build process is gone, so is the reason for this window.
    if ($ParentPid -gt 0) {
        if (-not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { $form.Close() }
    }
})

if ($DemoMode) {
    $liveLabel.Text = 'Temporary drives right now:   (DEMO - example rows, nothing is mounted)'
    $liveLabel.ForeColor = [System.Drawing.Color]::FromArgb(160, 90, 0)
}

Update-List
$status.Text = 'Starting...'
$timer.Start()

$form.Add_Shown({ $form.Activate() })
[void]$form.ShowDialog()

$timer.Stop()
$timer.Dispose()
$form.Dispose()
