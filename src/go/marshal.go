package ghostcom

import (
	"fmt"
	"unsafe"
)

// Conversion between wire structs and byte buffers.
//
// Deliberately NOT encoding/binary. Two reasons:
//
//   - binary.Read uses reflection and panics outright on a struct with
//     unexported fields ("reflect.Value.SetUint using value obtained
//     using unexported field"). The wire structs carry explicit padding
//     fields to match the driver's C layout, and exporting padding just
//     to appease the marshaller would put noise in the public API.
//   - binary.Read would byte-swap on a big-endian host, which is wrong:
//     the driver hands back native-endian structs, not a defined-endian
//     wire format. A direct copy is the accurate operation as well as
//     the faster one.
//
// The structs are fixed-size and plain-old-data with a layout asserted
// at init (see wire.go), so viewing one as bytes is sound.

// asBytes exposes a struct's memory as a byte slice.
//
// The returned slice aliases v — it must not outlive it, and callers
// must not retain it past the surrounding call.
func asBytes[T any](v *T) []byte {
	return unsafe.Slice((*byte)(unsafe.Pointer(v)), unsafe.Sizeof(*v))
}

// MarshalBinary returns the snapshot's raw bytes, exactly as the driver
// sent them. Implements encoding.BinaryMarshaler.
//
// This is what callers should use to forward a snapshot verbatim —
// encoding/binary would panic on the struct's unexported padding.
// The result is a copy, safe to retain.
func (s *SignalState) MarshalBinary() ([]byte, error) {
	out := make([]byte, unsafe.Sizeof(*s))
	copy(out, asBytes(s))
	return out, nil
}

// UnmarshalBinary fills the snapshot from raw driver bytes.
// Implements encoding.BinaryUnmarshaler.
func (s *SignalState) UnmarshalBinary(b []byte) error { return fromBytes(b, s) }

// fromBytes copies a struct out of a byte buffer.
func fromBytes[T any](b []byte, v *T) error {
	size := int(unsafe.Sizeof(*v))
	if len(b) < size {
		return fmt.Errorf("ghostcom: need %d bytes, got %d", size, len(b))
	}
	copy(unsafe.Slice((*byte)(unsafe.Pointer(v)), size), b[:size])
	return nil
}
