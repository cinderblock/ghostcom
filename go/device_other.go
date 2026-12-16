//go:build !windows

package ghostcom

// Fallback layer for platforms with no GhostCOM driver.
//
// Mirrors the Windows device API exactly so the platform-neutral code
// above compiles unchanged. Every operation fails with
// ErrUnsupportedPlatform, which keeps the package and the ghostcom
// command building and running on Linux and macOS — useful for CI
// coverage of the shared code, and it lets the CLI print something
// helpful instead of not existing.

// Supported reports whether this build can talk to a driver.
const Supported = false

// Backend names the active platform layer, for diagnostics.
const Backend = "unsupported"

type device struct{}

type overlapped struct{}

func newOverlapped() (*overlapped, error) { return nil, ErrUnsupportedPlatform }

func (o *overlapped) reset() {}
func (o *overlapped) close() {}

func openControl() (*device, error)                  { return nil, ErrUnsupportedPlatform }
func openCompanion(companionIndex uint32) (*device, error) { return nil, ErrUnsupportedPlatform }

func (d *device) ioctl(code uint32, in []byte, outLen int) ([]byte, error) {
	return nil, ErrUnsupportedPlatform
}

func (d *device) ioctlOverlapped(o *overlapped, code uint32, in []byte, outLen int) ([]byte, error) {
	return nil, ErrUnsupportedPlatform
}

func (d *device) read(o *overlapped, buf []byte) (int, error) {
	return 0, ErrUnsupportedPlatform
}

func (d *device) writeAll(o *overlapped, data []byte) error { return ErrUnsupportedPlatform }

// removePortDevice removes the OS device record a destroyed port leaves
// behind. There is nothing to remove where there is no driver.
func removePortDevice(portNumber uint32) error { return nil }

func (d *device) cancelIO()    {}
func (d *device) close() error { return nil }
