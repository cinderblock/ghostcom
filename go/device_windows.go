//go:build windows

package ghostcom

import (
	"errors"
	"fmt"
	"syscall"
	"unsafe"
)

// Windows device layer.
//
// No cgo and no external module: everything here is syscall plus three
// kernel32 entry points that Go's syscall package does not export.
//
// Two things are easy to get wrong and expensive to debug:
//
//   - The control device is opened synchronously; companion devices are
//     opened overlapped. Issuing a synchronous DeviceIoControl against
//     an overlapped handle is undefined and hangs rather than failing.
//     Use ioctl only on the control device, ioctlOverlapped elsewhere.
//   - Every concurrent operation needs its own OVERLAPPED. Sharing one
//     lets the kernel write completion status into a structure another
//     operation believes it owns.

// Resolved by hand because Go's syscall package does not export these
// on Windows. Using LazyDLL rather than golang.org/x/sys keeps the
// module dependency-free.
var (
	kernel32             = syscall.NewLazyDLL("kernel32.dll")
	procDeviceIoControl  = kernel32.NewProc("DeviceIoControl")
	procGetOverlappedRes = kernel32.NewProc("GetOverlappedResult")
	procCancelIoEx       = kernel32.NewProc("CancelIoEx")
	procCreateEventW     = kernel32.NewProc("CreateEventW")
)

const (
	fileFlagOverlapped     = 0x40000000
	errorOperationAborted  = 995
	controlDevicePath      = `\\.\GCOMControl`
)

// Supported reports whether this build can talk to a driver.
const Supported = true

// Backend names the active platform layer, for diagnostics.
const Backend = "windows-kmdf"

type device struct {
	handle syscall.Handle
	path   string
}

type overlapped struct {
	ov    syscall.Overlapped
	event syscall.Handle
}

func newOverlapped() (*overlapped, error) {
	// Manual reset, initially unsignalled — what GetOverlappedResult
	// expects.
	h, _, err := procCreateEventW.Call(0, 1, 0, 0)
	if h == 0 {
		return nil, fmt.Errorf("CreateEventW: %w", err)
	}
	event := syscall.Handle(h)
	o := &overlapped{event: event}
	o.ov.HEvent = event
	return o, nil
}

func (o *overlapped) reset() {
	event := o.event
	o.ov = syscall.Overlapped{}
	o.ov.HEvent = event
}

func (o *overlapped) close() {
	if o.event != 0 {
		syscall.CloseHandle(o.event)
		o.event = 0
	}
}

func openControl() (*device, error) {
	d, err := openDevice(controlDevicePath, syscall.FILE_ATTRIBUTE_NORMAL)
	// ERROR_FILE_NOT_FOUND on a device path means the object is not
	// there at all. Anything else (a sharing violation from another
	// process holding the control device) keeps its own error.
	if errors.Is(err, syscall.ERROR_FILE_NOT_FOUND) {
		return nil, ErrDriverNotInstalled
	}
	return d, err
}

func openCompanion(companionIndex uint32) (*device, error) {
	return openDevice(
		fmt.Sprintf(`\\.\GCOM%d`, companionIndex),
		syscall.FILE_ATTRIBUTE_NORMAL|fileFlagOverlapped,
	)
}

func openDevice(path string, flags uint32) (*device, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := syscall.CreateFile(
		p,
		syscall.GENERIC_READ|syscall.GENERIC_WRITE,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE,
		nil,
		syscall.OPEN_EXISTING,
		flags,
		0,
	)
	if err != nil {
		return nil, fmt.Errorf("opening %s: %w", path, err)
	}
	return &device{handle: h, path: path}, nil
}

// ioctl issues an IOCTL on a synchronously opened handle. Only correct
// for the control device.
func (d *device) ioctl(code uint32, in []byte, outLen int) ([]byte, error) {
	var out []byte
	var outPtr uintptr
	if outLen > 0 {
		out = make([]byte, outLen)
		outPtr = uintptr(unsafe.Pointer(&out[0]))
	}
	var inPtr uintptr
	if len(in) > 0 {
		inPtr = uintptr(unsafe.Pointer(&in[0]))
	}

	var returned uint32
	r, _, err := procDeviceIoControl.Call(
		uintptr(d.handle),
		uintptr(code),
		inPtr, uintptr(len(in)),
		outPtr, uintptr(outLen),
		uintptr(unsafe.Pointer(&returned)),
		0,
	)
	if r == 0 {
		return nil, fmt.Errorf("IOCTL 0x%08X: %w", code, err)
	}
	if out == nil {
		return nil, nil
	}
	return out[:returned], nil
}

// ioctlOverlapped issues an IOCTL on an overlapped handle and waits.
// A nil result with a nil error means the operation was cancelled,
// which is how the inverted-call signal wait ends during shutdown.
func (d *device) ioctlOverlapped(o *overlapped, code uint32, in []byte, outLen int) ([]byte, error) {
	o.reset()

	var out []byte
	var outPtr uintptr
	if outLen > 0 {
		out = make([]byte, outLen)
		outPtr = uintptr(unsafe.Pointer(&out[0]))
	}
	var inPtr uintptr
	if len(in) > 0 {
		inPtr = uintptr(unsafe.Pointer(&in[0]))
	}

	r, _, err := procDeviceIoControl.Call(
		uintptr(d.handle),
		uintptr(code),
		inPtr, uintptr(len(in)),
		outPtr, uintptr(outLen),
		0,
		uintptr(unsafe.Pointer(&o.ov)),
	)
	if r == 0 {
		if errno, ok := err.(syscall.Errno); !ok || errno != syscall.ERROR_IO_PENDING {
			return nil, fmt.Errorf("IOCTL 0x%08X: %w", code, err)
		}
	}

	n, cancelled, err := d.await(o)
	if err != nil {
		return nil, err
	}
	if cancelled {
		return nil, nil
	}
	if out == nil {
		return nil, nil
	}
	return out[:n], nil
}

// read blocks until bytes arrive. A zero count means EOF or cancelled.
func (d *device) read(o *overlapped, buf []byte) (int, error) {
	o.reset()
	var done uint32
	err := syscall.ReadFile(d.handle, buf, &done, &o.ov)
	if err != nil && err != syscall.ERROR_IO_PENDING {
		return 0, fmt.Errorf("ReadFile: %w", err)
	}
	n, cancelled, err := d.await(o)
	if err != nil || cancelled {
		return 0, err
	}
	return n, nil
}

// writeAll writes the whole buffer.
func (d *device) writeAll(o *overlapped, data []byte) error {
	for len(data) > 0 {
		o.reset()
		var done uint32
		err := syscall.WriteFile(d.handle, data, &done, &o.ov)
		if err != nil && err != syscall.ERROR_IO_PENDING {
			return fmt.Errorf("WriteFile: %w", err)
		}
		n, _, err := d.await(o)
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("device accepted no bytes")
		}
		data = data[n:]
	}
	return nil
}

// await waits for completion. The bool reports cancellation, which is
// the normal shutdown path rather than a failure.
func (d *device) await(o *overlapped) (int, bool, error) {
	ev, err := syscall.WaitForSingleObject(o.event, syscall.INFINITE)
	if err != nil {
		return 0, false, fmt.Errorf("WaitForSingleObject: %w", err)
	}
	if ev != 0 { // WAIT_OBJECT_0
		return 0, false, fmt.Errorf("WaitForSingleObject returned %d", ev)
	}

	var transferred uint32
	r, _, callErr := procGetOverlappedRes.Call(
		uintptr(d.handle),
		uintptr(unsafe.Pointer(&o.ov)),
		uintptr(unsafe.Pointer(&transferred)),
		0,
	)
	if r == 0 {
		if errno, ok := callErr.(syscall.Errno); ok && errno == errorOperationAborted {
			return 0, true, nil
		}
		return 0, false, fmt.Errorf("GetOverlappedResult: %w", callErr)
	}
	return int(transferred), false, nil
}

// cancelIO cancels every pending operation on this handle.
//
// Note this races a reader that has not yet issued its read: pair it
// with a stop flag and repeat until the reader actually stops.
func (d *device) cancelIO() {
	if d.handle != 0 {
		procCancelIoEx.Call(uintptr(d.handle), 0)
	}
}

func (d *device) close() error {
	if d.handle == 0 {
		return nil
	}
	h := d.handle
	d.handle = 0
	return syscall.CloseHandle(h)
}
