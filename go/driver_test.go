//go:build windows && driver

// Driver-backed integration tests: they create real virtual ports.
//
// They need the GhostCOM driver installed and loaded, so they build only
// with the "driver" tag and a plain `go test ./...` leaves them out. CI
// compiles them on a hosted runner and runs the binary in the blackhole
// throwaway VM (.github/workflows/ci.yml, driver-tests):
//
//	go test -c -tags driver -o ghostcom-driver.test.exe .
//	ghostcom-driver.test.exe -test.v
//
// Don't run them on a workstation: every create/destroy cycle leaves a
// phantom devnode behind (ISSUES.md, "Destroying a port leaves its PnP
// devnode and ComDB claim behind").
//
// The scenario matches rust/tests/driver.rs and
// python/tests/test_driver.py; keep the three in step.

package ghostcom_test

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"testing"
	"time"

	ghostcom "github.com/cinderblock/ghostcom/go"
)

const timeout = 5 * time.Second

func openControl(t *testing.T) *ghostcom.Control {
	t.Helper()
	c, err := ghostcom.OpenControl()
	if err != nil {
		t.Fatalf("open the control device: %v", err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

// createPort creates a port that is destroyed even if the test fails.
func createPort(t *testing.T, c *ghostcom.Control) ghostcom.CreatePortResponse {
	t.Helper()
	p, err := c.CreatePort(0)
	if err != nil {
		t.Fatalf("create a port: %v", err)
	}
	t.Cleanup(func() {
		if err := c.DestroyPort(p.CompanionIndex); err != nil {
			t.Errorf("destroy companion %d: %v", p.CompanionIndex, err)
		}
	})
	return p
}

func openCompanion(t *testing.T, p ghostcom.CreatePortResponse) *ghostcom.Port {
	t.Helper()
	port, err := ghostcom.OpenPort(p.CompanionIndex, p.PortNumber)
	if err != nil {
		t.Fatalf("open the companion: %v", err)
	}
	t.Cleanup(func() { port.Close() })
	return port
}

// openCOM opens \\.\COM<N> the way an ordinary application would.
func openCOM(t *testing.T, p ghostcom.CreatePortResponse) *os.File {
	t.Helper()
	f, err := os.OpenFile(fmt.Sprintf(`\\.\COM%d`, p.PortNumber), os.O_RDWR, 0)
	if err != nil {
		t.Fatalf("open COM%d: %v", p.PortNumber, err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

// within runs fn on a goroutine and fails the test if it doesn't finish
// in time, so a driver that never completes a request fails instead of
// hanging CI.
func within[T any](t *testing.T, what string, fn func() (T, error)) T {
	t.Helper()
	type result struct {
		v   T
		err error
	}
	ch := make(chan result, 1)
	go func() {
		v, err := fn()
		ch <- result{v, err}
	}()
	select {
	case r := <-ch:
		if r.err != nil {
			t.Fatalf("%s: %v", what, r.err)
		}
		return r.v
	case <-time.After(timeout):
		t.Fatalf("%s did not finish within %v", what, timeout)
		panic("unreachable")
	}
}

func TestProtocolMatches(t *testing.T) {
	c := openControl(t)
	v, err := c.CheckProtocol()
	if err != nil {
		t.Fatalf("check the protocol: %v", err)
	}
	if v.ProtocolMajor != ghostcom.ProtocolVersionMajor {
		t.Fatalf("protocol major %d, want %d", v.ProtocolMajor, ghostcom.ProtocolVersionMajor)
	}
}

func TestCreateListDestroy(t *testing.T) {
	c := openControl(t)
	p, err := c.CreatePort(0)
	if err != nil {
		t.Fatalf("create a port: %v", err)
	}
	listed := func() bool {
		ports, err := c.ListPorts()
		if err != nil {
			t.Fatalf("list ports: %v", err)
		}
		for _, q := range ports {
			if q.CompanionIndex == p.CompanionIndex && q.PortNumber == p.PortNumber {
				return true
			}
		}
		return false
	}
	if !listed() {
		c.DestroyPort(p.CompanionIndex)
		t.Fatal("the new port is not listed")
	}
	if err := c.DestroyPort(p.CompanionIndex); err != nil {
		t.Fatalf("destroy the port: %v", err)
	}
	if listed() {
		t.Fatal("the destroyed port is still listed")
	}
}

func TestCompanionToCOM(t *testing.T) {
	c := openControl(t)
	p := createPort(t, c)
	port := openCompanion(t, p)
	com := openCOM(t, p)

	msg := []byte("companion->COM from go")
	w, err := port.Writer()
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	if err := w.Write(msg); err != nil {
		t.Fatalf("companion write: %v", err)
	}

	// With a fresh handle's all-zero COMMTIMEOUTS, GhostCOM returns on the
	// first data rather than the full count (ISSUES.md); ReadFull loops.
	got := within(t, "COM read", func() ([]byte, error) {
		buf := make([]byte, len(msg))
		_, err := io.ReadFull(com, buf)
		return buf, err
	})
	if !bytes.Equal(got, msg) {
		t.Fatalf("COM read %q, want %q", got, msg)
	}
}

func TestCOMToCompanion(t *testing.T) {
	c := openControl(t)
	p := createPort(t, c)
	port := openCompanion(t, p)
	com := openCOM(t, p)

	msg := []byte("COM->companion from go")
	if _, err := com.Write(msg); err != nil {
		t.Fatalf("COM write: %v", err)
	}

	r, err := port.Reader()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	got := within(t, "companion read", func() ([]byte, error) {
		var got []byte
		buf := make([]byte, 256)
		for len(got) < len(msg) {
			n, err := r.Read(buf)
			if err != nil {
				return got, err
			}
			if n == 0 {
				return got, fmt.Errorf("end-of-stream after %d bytes", len(got))
			}
			got = append(got, buf[:n]...)
		}
		return got, nil
	})
	if !bytes.Equal(got, msg) {
		t.Fatalf("companion read %q, want %q", got, msg)
	}
}

func TestCOMOpenSignal(t *testing.T) {
	c := openControl(t)
	p := createPort(t, c)
	port := openCompanion(t, p)
	w, err := port.Watcher()
	if err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		for {
			s, err := w.Wait()
			switch {
			case err != nil:
				done <- err
				return
			case s == nil:
				done <- fmt.Errorf("wait cancelled")
				return
			case s.ChangedMask&ghostcom.ChangedComOpen != 0:
				done <- nil
				return
			}
		}
	}()
	// Changes with no pending waiter are lost (ISSUES.md, "Signal changes
	// with no pending waiter are lost"), so let the wait reach the driver.
	time.Sleep(200 * time.Millisecond)

	openCOM(t, p)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("signal watcher: %v", err)
		}
	case <-time.After(timeout):
		port.CancelIO() // unblock the watcher so the port can close
		t.Fatalf("no COM_OPEN signal within %v", timeout)
	}
}

func TestSetSignalsRoundTrip(t *testing.T) {
	c := openControl(t)
	p := createPort(t, c)
	port := openCompanion(t, p)

	for _, want := range [][2]bool{{true, true}, {true, false}, {false, true}, {false, false}} {
		if err := port.SetSignals(want[0], want[1]); err != nil {
			t.Fatalf("set signals %v: %v", want, err)
		}
		s, err := port.Signals()
		if err != nil {
			t.Fatalf("get signals: %v", err)
		}
		got := [2]bool{s.DtrState != 0, s.RtsState != 0}
		if got != want {
			t.Errorf("set_signals%v read back %v", want, got)
		}
	}
}
