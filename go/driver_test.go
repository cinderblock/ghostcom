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
// Don't run them on a workstation: they create and uninstall real
// devices, kill child processes and need administrator rights, and the
// driver only ever runs in the CI VM.
//
// The scenario matches rust/tests/driver.rs and
// python/tests/test_driver.py; keep the three in step. The devnode-cleanup
// and process-exit cases mirror node/tests/devnode-cleanup.test.ts and
// node/tests/process-exit.test.ts.

package ghostcom_test

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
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

	// Open the COM side before any wait is pending: the driver latches the
	// change, so the first wait must still report it.
	openCOM(t, p)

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

// ── devnode cleanup ───────────────────────────────────────────

// ps runs a PowerShell script and returns its trimmed stdout. These
// checks read PnP and the registry independently of the binding.
func ps(t *testing.T, script string) string {
	t.Helper()
	out, err := exec.Command(`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
		"-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script).Output()
	if err != nil {
		t.Fatalf("powershell: %v", err)
	}
	return strings.TrimSpace(string(out))
}

// devnodePorts lists the port numbers of every GCOM\COMPORT devnode,
// present or not. The driver makes the port number the PDO's instance
// ID; PnP may prefix it.
func devnodePorts(t *testing.T) []uint32 {
	out := ps(t, `Get-PnpDevice -ErrorAction SilentlyContinue |
		Where-Object { $_.InstanceId -like 'GCOM\COMPORT\*' } |
		ForEach-Object { $_.InstanceId }`)
	var ports []uint32
	for _, id := range strings.Split(out, "\n") {
		id = strings.TrimSpace(id)
		leaf := id[strings.LastIndexByte(id, '\\')+1:]
		leaf = leaf[strings.LastIndexByte(leaf, '&')+1:]
		if n, err := strconv.ParseUint(leaf, 10, 32); err == nil {
			ports = append(ports, uint32(n))
		}
	}
	return ports
}

func hasDevnode(t *testing.T, n uint32) bool {
	for _, p := range devnodePorts(t) {
		if p == n {
			return true
		}
	}
	return false
}

// installedInPorts reports whether COM<n> is installed in the Ports class
// (which is what claims its number).
func installedInPorts(t *testing.T, n uint32) bool {
	return strings.Contains(ps(t, fmt.Sprintf(
		`Get-PnpDevice -Class Ports -Status OK -ErrorAction SilentlyContinue |
			Where-Object { $_.FriendlyName -match '\(COM%d\)' } |
			ForEach-Object { 'OK' }`, n)), "OK")
}

// comDBClaims reports whether COM<n> is claimed in the COM Name Arbiter
// database.
func comDBClaims(t *testing.T, n uint32) bool {
	out := ps(t, `(Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\COM Name Arbiter' -Name ComDB).ComDB -join ','`)
	var data []byte
	for _, b := range strings.Split(out, ",") {
		if v, err := strconv.ParseUint(strings.TrimSpace(b), 10, 8); err == nil {
			data = append(data, byte(v))
		}
	}
	i := int(n) - 1
	return i>>3 < len(data) && (data[i>>3]>>(i&7))&1 == 1
}

func waitFor(limit, poll time.Duration, check func() bool) bool {
	deadline := time.Now().Add(limit)
	for {
		if check() {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(poll)
	}
}

func TestDestroyRemovesDevnodeAndComDBClaim(t *testing.T) {
	c := openControl(t)
	p, err := c.CreatePort(0)
	if err != nil {
		t.Fatalf("create a port: %v", err)
	}
	n := p.PortNumber
	destroyed := false
	defer func() {
		if !destroyed {
			c.DestroyPort(p.CompanionIndex)
		}
	}()

	// Let PnP enumerate it and msports install it (that is what claims the
	// COM number), so there is something to leak.
	if !waitFor(20*time.Second, 500*time.Millisecond, func() bool { return installedInPorts(t, n) }) {
		t.Fatalf("COM%d was never installed", n)
	}
	if !hasDevnode(t, n) {
		t.Fatalf("COM%d has no devnode", n)
	}
	if !comDBClaims(t, n) {
		t.Fatalf("COM%d is not claimed in ComDB", n)
	}

	if err := c.DestroyPort(p.CompanionIndex); err != nil {
		t.Fatalf("destroy the port: %v", err)
	}
	destroyed = true

	if !waitFor(5*time.Second, 500*time.Millisecond, func() bool { return !hasDevnode(t, n) }) {
		t.Errorf("COM%d's devnode survived destroy", n)
	}
	if comDBClaims(t, n) {
		t.Errorf("COM%d's ComDB claim survived destroy", n)
	}
}

// ── process exit ──────────────────────────────────────────────

const (
	childEnv  = "GHOSTCOM_TEST_CHILD"
	childMark = "GHOSTCOM_TEST_CHILD_PORT "
)

// TestProcessExitChild is not a real test: it is the child process for the
// process-exit tests, which re-run this binary with only it selected and
// GHOSTCOM_TEST_CHILD set. It creates a port, opens its companion if
// asked, reports the companion index, then idles until killed. Without
// the variable it does nothing.
func TestProcessExitChild(t *testing.T) {
	mode := os.Getenv(childEnv)
	if mode == "" {
		return
	}
	c, err := ghostcom.OpenControl()
	if err != nil {
		t.Fatalf("child: open the control device: %v", err)
	}
	p, err := c.CreatePort(0)
	if err != nil {
		t.Fatalf("child: create a port: %v", err)
	}
	if mode == "open" {
		if _, err := ghostcom.OpenPort(p.CompanionIndex, p.PortNumber); err != nil {
			t.Fatalf("child: open the companion: %v", err)
		}
	}
	fmt.Printf("%s%d\n", childMark, p.CompanionIndex)
	// Not select{}: with every goroutine blocked the runtime aborts with
	// "all goroutines are asleep - deadlock!", and the child must be killed.
	for {
		time.Sleep(time.Hour)
	}
}

// runAndKill runs TestProcessExitChild in a child process, waits for it to
// report its port, then kills it (TerminateProcess: no deferred calls, no
// destroy). Returns the port's companion index.
func runAndKill(t *testing.T, openCompanion bool) uint32 {
	t.Helper()
	mode := "create"
	if openCompanion {
		mode = "open"
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestProcessExitChild$")
	cmd.Env = append(os.Environ(), childEnv+"="+mode)
	cmd.Stderr = os.Stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start the child: %v", err)
	}
	defer func() {
		cmd.Process.Kill()
		cmd.Wait()
	}()

	reported := make(chan uint32, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			if at := strings.Index(sc.Text(), childMark); at >= 0 {
				rest := sc.Text()[at+len(childMark):]
				if n, err := strconv.ParseUint(strings.TrimSpace(rest), 10, 32); err == nil {
					reported <- uint32(n)
				}
				return
			}
		}
	}()
	select {
	case ci := <-reported:
		return ci
	case <-time.After(15 * time.Second):
		t.Fatal("the child never reported its port")
		panic("unreachable")
	}
}

func isListed(t *testing.T, c *ghostcom.Control, companionIndex uint32) bool {
	ports, err := c.ListPorts()
	if err != nil {
		t.Fatalf("list ports: %v", err)
	}
	for _, p := range ports {
		if p.CompanionIndex == companionIndex {
			return true
		}
	}
	return false
}

func waitGone(t *testing.T, c *ghostcom.Control, companionIndex uint32) bool {
	return waitFor(5*time.Second, 100*time.Millisecond, func() bool { return !isListed(t, c, companionIndex) })
}

func TestUnattachedPortDiesWithItsKilledCreator(t *testing.T) {
	c := openControl(t)
	ci := runAndKill(t, false)
	defer c.DestroyPort(ci)
	if !waitGone(t, c, ci) {
		t.Fatal("a port whose companion was never opened outlived its killed creator")
	}
}

func TestAttachedPortDiesWithItsKilledOwner(t *testing.T) {
	c := openControl(t)
	ci := runAndKill(t, true)
	defer c.DestroyPort(ci)
	if !waitGone(t, c, ci) {
		t.Fatal("a port with an open companion outlived its killed owner")
	}
}

func TestCreatedPortStaysWhileItsProcessLives(t *testing.T) {
	// Created through a Control that is then closed: that must not destroy
	// it either.
	other, err := ghostcom.OpenControl()
	if err != nil {
		t.Fatalf("open the control device: %v", err)
	}
	p, err := other.CreatePort(0)
	other.Close()
	if err != nil {
		t.Fatalf("create a port: %v", err)
	}
	c := openControl(t)
	defer c.DestroyPort(p.CompanionIndex)
	time.Sleep(300 * time.Millisecond)
	if !isListed(t, c, p.CompanionIndex) {
		t.Fatal("a port this process created vanished while the process lives")
	}
}
