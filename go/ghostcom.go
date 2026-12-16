// Package ghostcom creates virtual COM ports on Windows, backed by the
// GhostCOM KMDF kernel driver.
//
// Create fake serial ports that appear as real COM ports to the
// operating system. External applications open and use them as if they
// were physical serial devices, while your code drives the other end.
//
// This is a pure-Go binding: no cgo, and no module dependencies. The
// driver is the only architecture-specific piece, so the package
// cross-compiles anywhere and ARM64 comes free.
//
//	control, err := ghostcom.OpenControl()
//	info, err := control.CreatePort(10)      // 0 auto-assigns
//	port, err := ghostcom.OpenPort(info.CompanionIndex, info.PortNumber)
//	writer, err := port.Writer()
//	writer.Write([]byte("hello"))
//
// GhostCOM is Windows-only today; every operation returns
// ErrUnsupportedPlatform elsewhere. See
// plans/linux-macos-implementation.md.
package ghostcom

import (
	"errors"
	"fmt"
	"sync"
	"unsafe"
)

// DriverNotInstalledHelp is the guidance shown when the driver is
// missing. Exported so the library error, the CLI and any downstream
// tool all say the same thing.
const DriverNotInstalledHelp = `GhostCOM driver is not installed.

The driver is a separate, system-wide component - this package does not
bundle it. Install it once, as Administrator:

  1. Download ghostcom-driver-<version>-<arch>.zip from
     https://github.com/cinderblock/ghostcom/releases
  2. Unpack it, then run:
     pnputil /add-driver ghostcom.inf /install

Builds are currently TEST-SIGNED, so the machine also needs:
     bcdedit /set testsigning on      (reboot required)`

// ErrDriverNotInstalled is returned when \.\GCOMControl cannot be
// opened because the device object is not there — the driver was never
// installed, or has been removed.
//
// Separated from a generic open failure because the raw message ("The
// system cannot find the file specified") tells a user nothing about
// what to do.
var ErrDriverNotInstalled = errors.New(DriverNotInstalledHelp)

// ErrUnsupportedPlatform is returned by every operation on a platform
// with no GhostCOM driver.
var ErrUnsupportedPlatform = errors.New(
	"ghostcom: only implemented for Windows; this build has no driver backend")

// DeviceRecordError reports that a port was destroyed, but removing the
// device record Windows keeps for it (its non-present PnP devnode and COM
// Name Arbiter claim) failed. Needs administrator rights.
type DeviceRecordError struct {
	PortNumber uint32 // the destroyed port's COM number
	Step       string // the setup call that failed
	Err        error  // the underlying OS error
}

func (e *DeviceRecordError) Error() string {
	return fmt.Sprintf(
		"ghostcom: COM%d was destroyed, but removing its device record failed (%s; needs administrator): %v",
		e.PortNumber, e.Step, e.Err)
}

func (e *DeviceRecordError) Unwrap() error { return e.Err }

// Control is an open connection to the driver's control device.
//
// Port lifetime: CreatePort creates every port on one control handle that
// lives as long as this process, with CreateFlagOwnedByHandle. Until the
// port's companion is opened that handle owns it, so if the process dies
// in between (killed, crashed) the OS closes the handle and the driver
// destroys the port. Once a companion is open its handle owns the port
// instead, and closing it destroys the port. Use CreatePersistentPort for
// a port that must outlive this process, as `ghostcom create` does.
//
// DestroyPort also removes the device record Windows keeps for the port
// (its PnP devnode and COM-number claim), so destroyed ports don't pile up
// as phantom devices.
type Control struct {
	dev *device
}

// OpenControl opens the driver's control device.
//
// Fails if the driver is not installed, or if another process currently
// holds the control device open.
func OpenControl() (*Control, error) {
	d, err := openControl()
	if err != nil {
		return nil, err
	}
	return &Control{dev: d}, nil
}

// IsDriverAvailable reports whether the control device can be opened.
func IsDriverAvailable() bool {
	c, err := OpenControl()
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// Version queries the driver's version and protocol information.
func (c *Control) Version() (VersionInfo, error) {
	var v VersionInfo
	size := int(unsafe.Sizeof(v))
	raw, err := c.dev.ioctl(IoctlGetVersion, nil, size)
	if err != nil {
		return v, err
	}
	if len(raw) < size {
		return v, fmt.Errorf("ghostcom: short version response: %d bytes, expected %d", len(raw), size)
	}
	if err := fromBytes(raw, &v); err != nil {
		return v, err
	}
	return v, nil
}

// CheckProtocol verifies the driver speaks a protocol major version this
// binding understands.
//
// Major versions are incompatible by definition, so call this once after
// opening rather than discovering a layout mismatch later as garbled
// fields.
func (c *Control) CheckProtocol() (VersionInfo, error) {
	v, err := c.Version()
	if err != nil {
		return v, err
	}
	if v.ProtocolMajor != ProtocolVersionMajor {
		return v, fmt.Errorf(
			"ghostcom: protocol mismatch: driver speaks v%d, this binding expects v%d",
			v.ProtocolMajor, ProtocolVersionMajor)
	}
	return v, nil
}

// ListPorts lists every virtual port the driver currently has.
func (c *Control) ListPorts() ([]PortInfo, error) {
	headerSize := int(unsafe.Sizeof(ListPortsHeader{}))
	entrySize := int(unsafe.Sizeof(PortInfo{}))

	raw, err := c.dev.ioctl(IoctlListPorts, nil, headerSize+MaxPorts*entrySize)
	if err != nil {
		return nil, err
	}
	if len(raw) < headerSize {
		// An empty table returns an empty payload rather than an error.
		return nil, nil
	}

	var header ListPortsHeader
	if err := fromBytes(raw, &header); err != nil {
		return nil, err
	}

	// Trust the smaller of what the header claims and what actually
	// arrived; a malformed count must not read past the buffer.
	byBytes := (len(raw) - headerSize) / entrySize
	count := int(header.Count)
	if count > byBytes {
		count = byBytes
	}
	if count > MaxPorts {
		count = MaxPorts
	}

	ports := make([]PortInfo, 0, count)
	for i := 0; i < count; i++ {
		start := headerSize + i*entrySize
		var p PortInfo
		if err := fromBytes(raw[start:start+entrySize], &p); err != nil {
			return nil, err
		}
		ports = append(ports, p)
	}
	return ports, nil
}

// owner is the process-lifetime control handle that owns ports until
// their companion opens (see Control). Opened on first use and never
// closed: process exit closes it, which is the point.
var owner struct {
	sync.Mutex
	dev *device
}

func ownerDevice() (*device, error) {
	owner.Lock()
	defer owner.Unlock()
	if owner.dev == nil {
		d, err := openControl()
		if err != nil {
			return nil, err
		}
		owner.dev = d
	}
	return owner.dev, nil
}

func createOn(dev *device, portNumber, flags uint32) (CreatePortResponse, error) {
	var resp CreatePortResponse
	req := CreatePortRequest{PortNumber: portNumber, Flags: flags}

	size := int(unsafe.Sizeof(resp))
	raw, err := dev.ioctl(IoctlCreatePort, asBytes(&req), size)
	if err != nil {
		return resp, err
	}
	if len(raw) < size {
		return resp, fmt.Errorf("ghostcom: short create-port response: %d bytes, expected %d", len(raw), size)
	}
	if err := fromBytes(raw, &resp); err != nil {
		return resp, err
	}
	return resp, nil
}

// CreatePort creates a virtual COM port that lives no longer than this
// process. A portNumber of 0 asks the driver to auto-assign the lowest
// free number.
//
// The port is owned by a control handle this process holds open for its
// whole lifetime (not by c), so it survives c.Close. It is destroyed by
// DestroyPort, by closing its companion once one has been opened, or by
// this process exiting or being killed, whichever comes first.
func (c *Control) CreatePort(portNumber uint32) (CreatePortResponse, error) {
	dev, err := ownerDevice()
	if err != nil {
		return CreatePortResponse{}, err
	}
	return createOn(dev, portNumber, CreateFlagOwnedByHandle)
}

// CreatePersistentPort creates a virtual COM port that outlives this
// process. It stays until DestroyPort is called (from any process) or a
// companion that opened it closes. This is what `ghostcom create` uses;
// prefer CreatePort otherwise, so a crash cannot leak the port.
func (c *Control) CreatePersistentPort(portNumber uint32) (CreatePortResponse, error) {
	return createOn(c.dev, portNumber, 0)
}

// DestroyPort destroys a virtual COM port by its companion index, and the
// device record Windows keeps for it (its PnP devnode and COM-number
// claim).
//
// Destroying a port that is already gone succeeds (the driver may have
// reaped it when its companion closed), and still removes the record.
// Removing the record needs administrator rights, as destroying does; if
// only that part fails the error is a *DeviceRecordError.
func (c *Control) DestroyPort(companionIndex uint32) error {
	req := DestroyPortRequest{CompanionIndex: companionIndex}
	if _, err := c.dev.ioctl(IoctlDestroyPort, asBytes(&req), 0); err != nil {
		return err
	}
	// The companion index is the port number: the driver pairs COM<N> with
	// GCOM<N> (driver/windows/src/portpair.c).
	return removePortDevice(companionIndex)
}

// Close closes the control device.
func (c *Control) Close() error { return c.dev.close() }

// ── companion device ──────────────────────────────────────────

// Port is an open companion device for one virtual port.
//
// The companion is the end you hold: bytes written here surface at
// \\.\COM<N> for whatever external application has it open, and bytes
// that application writes arrive here.
type Port struct {
	dev            *device
	PortNumber     uint32
	CompanionIndex uint32
}

// OpenPort opens the companion device for companionIndex.
//
// portNumber is carried purely so callers can report it; the driver
// identifies the device by companion index. Pass 0 if unknown.
func OpenPort(companionIndex, portNumber uint32) (*Port, error) {
	d, err := openCompanion(companionIndex)
	if err != nil {
		return nil, err
	}
	return &Port{dev: d, CompanionIndex: companionIndex, PortNumber: portNumber}, nil
}

// Reader is the reading half of a Port. Each half owns its own I/O
// context, which is what makes concurrent read and write on one handle
// safe.
type Reader struct {
	dev *device
	ov  *overlapped
}

// Writer is the writing half of a Port.
type Writer struct {
	dev *device
	ov  *overlapped
}

// SignalWatcher blocks until the COM side changes something.
type SignalWatcher struct {
	dev *device
	ov  *overlapped
}

// Reader takes a reading half.
func (p *Port) Reader() (*Reader, error) {
	o, err := newOverlapped()
	if err != nil {
		return nil, err
	}
	return &Reader{dev: p.dev, ov: o}, nil
}

// Writer takes a writing half.
func (p *Port) Writer() (*Writer, error) {
	o, err := newOverlapped()
	if err != nil {
		return nil, err
	}
	return &Writer{dev: p.dev, ov: o}, nil
}

// Watcher takes a signal watcher.
func (p *Port) Watcher() (*SignalWatcher, error) {
	o, err := newOverlapped()
	if err != nil {
		return nil, err
	}
	return &SignalWatcher{dev: p.dev, ov: o}, nil
}

// Read blocks until bytes arrive from the COM side.
//
// A count of 0 means end-of-stream, which is also what a cancelled read
// reports — shutdown and genuine EOF look the same, which is usually
// what callers want.
func (r *Reader) Read(buf []byte) (int, error) { return r.dev.read(r.ov, buf) }

// Close releases the reader's I/O context.
func (r *Reader) Close() { r.ov.close() }

// Write writes the whole buffer to the COM side.
func (w *Writer) Write(data []byte) error { return w.dev.writeAll(w.ov, data) }

// Close releases the writer's I/O context.
func (w *Writer) Close() { w.ov.close() }

// Wait waits for the next signal change.
//
// A nil state with a nil error means the wait was cancelled — the normal
// shutdown path — so callers can end their loop without treating
// teardown as an error.
func (s *SignalWatcher) Wait() (*SignalState, error) {
	size := int(unsafe.Sizeof(SignalState{}))
	raw, err := s.dev.ioctlOverlapped(s.ov, IoctlWaitSignalChange, nil, size)
	if err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, nil // cancelled
	}
	if len(raw) < size {
		return nil, fmt.Errorf("ghostcom: short signal-change response: %d bytes, expected %d", len(raw), size)
	}
	var state SignalState
	if err := fromBytes(raw, &state); err != nil {
		return nil, err
	}
	return &state, nil
}

// Close releases the watcher's I/O context.
func (s *SignalWatcher) Close() { s.ov.close() }

// Signals reads the current serial signal state.
func (p *Port) Signals() (SignalState, error) {
	var state SignalState
	o, err := newOverlapped()
	if err != nil {
		return state, err
	}
	defer o.close()

	size := int(unsafe.Sizeof(state))
	raw, err := p.dev.ioctlOverlapped(o, IoctlGetSignals, nil, size)
	if err != nil {
		return state, err
	}
	if len(raw) < size {
		return state, fmt.Errorf("ghostcom: short get-signals response: %d bytes, expected %d", len(raw), size)
	}
	err = fromBytes(raw, &state)
	return state, err
}

// SetSignals sets the companion-side output signals.
//
// Null-modem crossover applies: DTR set here appears as DSR + DCD on the
// COM side, RTS appears as CTS.
func (p *Port) SetSignals(dtr, rts bool) error {
	o, err := newOverlapped()
	if err != nil {
		return err
	}
	defer o.close()

	req := SetSignalsRequest{}
	if dtr {
		req.DtrState = 1
	}
	if rts {
		req.RtsState = 1
	}
	_, err = p.dev.ioctlOverlapped(o, IoctlSetSignals, asBytes(&req), 0)
	return err
}

// InjectableErrors selects which RX faults to latch for the COM side.
//
// Mirrors the other bindings' vocabulary so documentation transfers.
// The zero value injects nothing.
type InjectableErrors struct {
	// Framing: receiver did not see the stop bit when expected (CE_FRAME).
	Framing bool
	// Parity: received parity bit did not match the configured parity.
	Parity bool
	// Overrun: UART FIFO overrun — a byte was lost before servicing.
	Overrun bool
	// RxOverflow: driver-queue overflow (CE_RXOVER). Usually
	// Port.SetDropPolicy is what you want; it sets this automatically
	// when writes exceed the cap.
	RxOverflow bool
	// LineBreak: a break condition on the line. Also fires SerialEvBreak.
	LineBreak bool
	// FireEvent controls whether SerialEvErr is fired via WaitCommEvent.
	// nil means "fire it if any error flag is set".
	FireEvent *bool
}

// ErrorMask is the OR-ed SerialError* mask these flags represent.
func (e InjectableErrors) ErrorMask() uint32 {
	var m uint32
	if e.Framing {
		m |= SerialErrorFraming
	}
	if e.Parity {
		m |= SerialErrorParity
	}
	if e.Overrun {
		m |= SerialErrorOverrun
	}
	if e.RxOverflow {
		m |= SerialErrorQueueOverrun
	}
	if e.LineBreak {
		m |= SerialErrorBreak
	}
	return m
}

// EventMask is the OR-ed SerialEv* mask to fire alongside.
func (e InjectableErrors) EventMask() uint32 {
	any := e.ErrorMask() != 0
	fire := any
	if e.FireEvent != nil {
		fire = *e.FireEvent
	}
	if !fire {
		return 0
	}
	var m uint32
	if any {
		m |= SerialEvErr
	}
	if e.LineBreak {
		// A break is an event an application may wait on independently
		// of the error bit.
		m |= SerialEvBreak
	}
	return m
}

// InjectErrors latches RX error flags for the COM side to observe.
//
// Emulates real UART and driver-queue faults without needing buggy
// hardware, so an application's error-handling paths can be exercised.
// Flags are latched — OR-ed into a pending set — and cleared when the
// COM side reads them, matching hardware LSR semantics.
func (p *Port) InjectErrors(e InjectableErrors) error {
	return p.InjectRawErrors(e.ErrorMask(), e.EventMask())
}

// InjectRawErrors is InjectErrors with the raw masks.
func (p *Port) InjectRawErrors(errorMask, fireEventMask uint32) error {
	o, err := newOverlapped()
	if err != nil {
		return err
	}
	defer o.close()

	req := InjectErrorsRequest{ErrorMask: errorMask, FireEventMask: fireEventMask}
	_, err = p.dev.ioctlOverlapped(o, IoctlInjectRxErrors, asBytes(&req), 0)
	return err
}

// SetDropPolicy caps how many bytes may sit queued for the COM side.
//
// Writes past the cap are dropped silently from the writer's point of
// view, but latch SerialErrorQueueOverrun and fire SerialEvErr for the
// reader — emulating a receiver that cannot keep up.
//
// Pass 0 to disable the cap and restore blocking backpressure.
func (p *Port) SetDropPolicy(maxRxQueued uint32) error {
	o, err := newOverlapped()
	if err != nil {
		return err
	}
	defer o.close()

	req := SetDropPolicyRequest{MaxRxQueued: maxRxQueued}
	_, err = p.dev.ioctlOverlapped(o, IoctlSetDropPolicy, asBytes(&req), 0)
	return err
}

// CancelIO cancels in-flight I/O on this device.
//
// A reader blocked in Read waits indefinitely for bytes that may never
// come. Call this during shutdown — but note it races a reader that has
// not yet issued its read, so pair it with a stop flag and repeat until
// the reader actually stops.
func (p *Port) CancelIO() { p.dev.cancelIO() }

// Close closes the companion device.
//
// The driver releases the port when its companion handle closes, so the
// port does not outlive this.
func (p *Port) Close() error { return p.dev.close() }
