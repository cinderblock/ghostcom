# Finding the Root\GhostCOM bus device. Dot-source this file.

<#
.SYNOPSIS
    Instance IDs of every Root\GhostCOM device node, in any state.

.DESCRIPTION
    Matches on the hardware ID, read from PnP's Enum key. The friendly name
    only exists once a driver has been installed on the node, so matching on
    that misses a node whose install failed. The installer then created a
    second one, which can never start: \Device\GCOMControl already exists.
#>
function Get-GhostComRootDevice {
    $enumRoot = 'HKLM:\SYSTEM\CurrentControlSet\Enum\ROOT'
    # @(): Get-ChildItem returns a bare object for a single key.
    foreach ($group in @(Get-ChildItem $enumRoot -ErrorAction Stop)) {
        foreach ($node in @(Get-ChildItem $group.PSPath -ErrorAction Stop)) {
            if ($node.GetValue('HardwareID') -contains 'Root\GhostCOM') {
                "ROOT\$($group.PSChildName)\$($node.PSChildName)"
            }
        }
    }
}
