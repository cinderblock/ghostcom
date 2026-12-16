//go:build windows

package ghostcom

import (
	"testing"
	"unsafe"
)

func TestInstancePortNumber(t *testing.T) {
	cases := []struct {
		id   string
		want uint32
		ok   bool
	}{
		{`GCOM\COMPORT\1&431A56F&1&30`, 30, true},
		{`GCOM\COMPORT\7`, 7, true},
		{`GCOM\COMPORT\1&431A56F&1&X`, 0, false},
	}
	for _, c := range cases {
		got, ok := instancePortNumber(c.id)
		if got != c.want || ok != c.ok {
			t.Errorf("instancePortNumber(%q) = %d, %v; want %d, %v", c.id, got, ok, c.want, c.ok)
		}
	}
}

func TestSpDevinfoDataSize(t *testing.T) {
	// SP_DEVINFO_DATA: DWORD, GUID, DWORD, ULONG_PTR.
	want := uintptr(28)
	if unsafe.Sizeof(uintptr(0)) == 8 {
		want = 32
	}
	if got := unsafe.Sizeof(spDevinfoData{}); got != want {
		t.Fatalf("sizeof(spDevinfoData) = %d, want %d", got, want)
	}
}
