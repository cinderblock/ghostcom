package ghostcom

import (
	"fmt"
	"unsafe"
)

// Wire protocol structures.
//
// Hand-kept mirror of src/driver/src/ioctls.h, which is canonical. The
// other copies live at src/node/addon/src/wire.rs, src/rust/src/wire.rs
// and src/python/ghostcom/_wire.py; a change to any must be applied to
// all of them.
//
// Every struct here is naturally aligned, matching the C compiler's
// default layout. Go lays out structs with the same alignment rules, so
// these match field-for-field — but see the init() guard at the bottom,
// which fails loudly rather than trusting that.

// Protocol version this binding is written against.
const (
	ProtocolVersionMajor uint16 = 1
	ProtocolVersionMinor uint16 = 0
)

// MaxPorts is the driver's hard cap on simultaneous ports
// (GCOM_MAX_PORTS in src/driver/src/driver.h). Used to size the
// list buffer: the driver truncates rather than reporting how much
// room it needs.
const MaxPorts = 64

// CreatePortRequest is the payload for "create port".
type CreatePortRequest struct {
	PortNumber uint32
}

// CreatePortResponse is the payload returned by "create port".
type CreatePortResponse struct {
	PortNumber     uint32
	CompanionIndex uint32
}

// DestroyPortRequest is the payload for "destroy port".
type DestroyPortRequest struct {
	CompanionIndex uint32
}

// PortInfo is per-port status, returned by "list ports".
type PortInfo struct {
	PortNumber     uint32
	CompanionIndex uint32
	// BOOLEAN widened to uint32 for alignment, as in the driver.
	ComSideOpen       uint32
	CompanionSideOpen uint32
}

// ListPortsHeader precedes Count PortInfo entries.
type ListPortsHeader struct {
	Count uint32
}

// VersionInfo is the driver version response.
type VersionInfo struct {
	Major         uint16
	Minor         uint16
	Patch         uint16
	ProtocolMajor uint16
	ProtocolMinor uint16
	Reserved      uint16
}

// SignalState is a complete signal state snapshot, mirroring the
// driver's GCOM_SIGNAL_STATE exactly.
type SignalState struct {
	SequenceNumber uint32
	ChangedMask    uint32

	// Serial line configuration, set by the COM-side application.
	BaudRate uint32
	StopBits uint8
	Parity   uint8
	DataBits uint8
	pad0     uint8

	// Modem control lines.
	DtrState   uint32
	RtsState   uint32
	BreakState uint32

	// Flow control: SERIAL_HANDFLOW fields.
	ControlHandshake uint32
	FlowReplace      uint32
	XonLimit         int32
	XoffLimit        int32

	// Special characters: SERIAL_CHARS fields.
	EofChar   uint8
	ErrorChar uint8
	BreakChar uint8
	EventChar uint8
	XonChar   uint8
	XoffChar  uint8
	pad1      [2]uint8

	// The COM side's WaitCommEvent mask.
	WaitMask uint32
}

// SetSignalsRequest is the payload for "set signals".
type SetSignalsRequest struct {
	DtrState uint32
	RtsState uint32
}

// ChangedMask bits.
const (
	ChangedBaud      uint32 = 0x0001
	ChangedLineCtrl  uint32 = 0x0002
	ChangedDtr       uint32 = 0x0004
	ChangedRts       uint32 = 0x0008
	ChangedBreak     uint32 = 0x0010
	ChangedHandflow  uint32 = 0x0020
	ChangedChars     uint32 = 0x0040
	ChangedWaitMask  uint32 = 0x0080
	ChangedComOpen   uint32 = 0x0100
	ChangedComClose  uint32 = 0x0200
)

// SERIAL_ERROR_* / SERIAL_EV_* bits, from ntddser.h.
const (
	SerialErrorQueueOverrun uint32 = 0x0001
	SerialErrorOverrun      uint32 = 0x0002
	SerialErrorParity       uint32 = 0x0004
	SerialErrorFraming      uint32 = 0x0008
	SerialErrorBreak        uint32 = 0x0010
)

// Protocol sync guard.
//
// These sizes come from the driver's C structs. If Go lays anything out
// differently — a mistyped field, a missing pad — the numbers move and
// the package panics at init instead of every field silently reading
// garbage.
func init() {
	expected := []struct {
		name string
		got  uintptr
		want uintptr
	}{
		{"CreatePortRequest", unsafe.Sizeof(CreatePortRequest{}), 4},
		{"CreatePortResponse", unsafe.Sizeof(CreatePortResponse{}), 8},
		{"DestroyPortRequest", unsafe.Sizeof(DestroyPortRequest{}), 4},
		{"PortInfo", unsafe.Sizeof(PortInfo{}), 16},
		{"ListPortsHeader", unsafe.Sizeof(ListPortsHeader{}), 4},
		{"VersionInfo", unsafe.Sizeof(VersionInfo{}), 12},
		{"SignalState", unsafe.Sizeof(SignalState{}), 56},
		{"SetSignalsRequest", unsafe.Sizeof(SetSignalsRequest{}), 8},
	}
	for _, e := range expected {
		if e.got != e.want {
			panic(fmt.Sprintf(
				"ghostcom: %s is %d bytes, expected %d — this binding was built "+
					"against a different ioctls.h", e.name, e.got, e.want))
		}
	}
}
