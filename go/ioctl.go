package ghostcom

// IOCTL codes.
//
// Mirrors driver/windows/src/ioctls.h, which is the canonical definition.
// The values come from the Win32 CTL_CODE macro; they are plain
// arithmetic, so this file compiles on any platform even though the
// driver is Windows-only.

// GcomDeviceType is the private device type for GCOM IOCTLs.
const GcomDeviceType = 0x8001

const (
	methodBuffered  = 0
	fileReadAccess  = 1
	fileWriteAccess = 2
)

// ctlCode reproduces the Win32 CTL_CODE macro.
func ctlCode(deviceType, function, method, access uint32) uint32 {
	return (deviceType << 16) | (access << 14) | (function << 2) | method
}

// Control-device IOCTLs.
var (
	IoctlCreatePort  = ctlCode(GcomDeviceType, 0x800, methodBuffered, fileWriteAccess)
	IoctlDestroyPort = ctlCode(GcomDeviceType, 0x801, methodBuffered, fileWriteAccess)
	IoctlListPorts   = ctlCode(GcomDeviceType, 0x802, methodBuffered, fileReadAccess)
	IoctlGetVersion  = ctlCode(GcomDeviceType, 0x803, methodBuffered, fileReadAccess)
)

// Companion-device IOCTLs.
var (
	IoctlWaitSignalChange = ctlCode(GcomDeviceType, 0x810, methodBuffered, fileReadAccess)
	IoctlGetSignals       = ctlCode(GcomDeviceType, 0x811, methodBuffered, fileReadAccess)
	IoctlSetSignals       = ctlCode(GcomDeviceType, 0x812, methodBuffered, fileWriteAccess)
	IoctlInjectRxErrors   = ctlCode(GcomDeviceType, 0x813, methodBuffered, fileWriteAccess)
	IoctlSetDropPolicy    = ctlCode(GcomDeviceType, 0x814, methodBuffered, fileWriteAccess)
)
