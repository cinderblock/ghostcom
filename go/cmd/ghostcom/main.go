// Command ghostcom is a small CLI for trying GhostCOM by hand.
//
// Deliberately mirrors the Rust and Python CLIs — same subcommands,
// same flags, same output shapes — so documentation and muscle memory
// transfer between bindings.
//
//	ghostcom status                   is the driver installed?
//	ghostcom version                  driver and protocol version
//	ghostcom list                     active virtual ports
//	ghostcom create [--number N]      create a port
//	ghostcom destroy <companion-idx>  tear one down
//	ghostcom install-driver           install the driver from a local copy
//	ghostcom                          create a port and pipe bytes through
//
// Status output goes to stderr, so stdout carries port bytes and
// nothing else in raw mode.
package main

import (
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	ghostcom "github.com/cinderblock/ghostcom/go"
)

const (
	exitOK          = 0
	exitFail        = 1
	exitNoDriver    = 2
	exitUnsupported = 3
)

// Framed record kinds, matching the Rust and Python CLIs.
const (
	kindData   byte = 0x01
	kindSignal byte = 0x02
)

func errf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "ghostcom: "+format+"\n", args...)
}

func main() { os.Exit(run()) }

func run() int {
	args := os.Args[1:]
	if len(args) > 0 {
		switch args[0] {
		case "status":
			return cmdStatus()
		case "version":
			return cmdVersion()
		case "list":
			return cmdList()
		case "create":
			return cmdCreate(args[1:])
		case "destroy":
			return cmdDestroy(args[1:])
		case "install-driver":
			return cmdInstallDriver(args[1:])
		case "help", "-h", "--help":
			usage()
			return exitOK
		}
	}
	return cmdPassthrough(args)
}

func usage() {
	fmt.Println(`Create and inspect virtual COM ports (GhostCOM)

Usage:
  ghostcom [options]                 create a port and pipe bytes through
  ghostcom status                    report whether the driver is reachable
  ghostcom version                   print the driver and protocol version
  ghostcom list                      list active virtual ports
  ghostcom create [--number N]       create a virtual COM port and exit
  ghostcom destroy <companion-index> destroy a port
  ghostcom install-driver [--from DIR]  install the kernel driver

Options (passthrough):
  --number N       port number to create (0 auto-assigns)
  --attach N       use an existing port by companion index. Does not keep
                   the port alive: the driver releases a port when its
                   companion handle closes.
  --no-input       receive only; never write stdin to the port
  --format FMT     raw (default), framed, or json
  --signals        report serial signal changes. In raw mode these go to
                   stderr so stdout stays pure data; in framed/json they
                   are records on stdout and this flag is implied.
  --dtr, --rts     assert companion-side DTR/RTS at startup`)
}

// ── commands ──────────────────────────────────────────────────

func cmdStatus() int {
	fmt.Printf("backend:   %s\n", ghostcom.Backend)
	fmt.Printf("supported: %v\n", ghostcom.Supported)
	if !ghostcom.Supported {
		errf("%v", ghostcom.ErrUnsupportedPlatform)
		return exitUnsupported
	}
	control, err := ghostcom.OpenControl()
	if err != nil {
		fmt.Println("driver:    NOT reachable")
		errf("%v", err)
		return exitNoDriver
	}
	defer control.Close()

	fmt.Println("driver:    reachable")
	v, err := control.Version()
	if err != nil {
		errf("%v", err)
		return exitFail
	}
	printVersion(v)
	ports, err := control.ListPorts()
	if err != nil {
		errf("%v", err)
		return exitFail
	}
	fmt.Printf("ports:     %d\n", len(ports))
	return exitOK
}

func cmdVersion() int {
	control, err := ghostcom.OpenControl()
	if err != nil {
		return fail(err)
	}
	defer control.Close()
	v, err := control.Version()
	if err != nil {
		return fail(err)
	}
	printVersion(v)
	return exitOK
}

func cmdList() int {
	control, err := ghostcom.OpenControl()
	if err != nil {
		return fail(err)
	}
	defer control.Close()

	ports, err := control.ListPorts()
	if err != nil {
		return fail(err)
	}
	if len(ports) == 0 {
		fmt.Println("No virtual ports.")
		return exitOK
	}
	fmt.Println("PORT     COMPANION  COM-OPEN  COMPANION-OPEN")
	for _, p := range ports {
		fmt.Printf("COM%-5d %-10d %-9s %s\n",
			p.PortNumber, p.CompanionIndex,
			yesNo(p.ComSideOpen), yesNo(p.CompanionSideOpen))
	}
	return exitOK
}

func cmdCreate(args []string) int {
	fs := flag.NewFlagSet("create", flag.ExitOnError)
	number := fs.Uint("number", 0, "COM port number to request (0 auto-assigns)")
	fs.Parse(args)

	control, err := ghostcom.OpenControl()
	if err != nil {
		return fail(err)
	}
	defer control.Close()

	// Persistent: the port must outlive this command.
	created, err := control.CreatePersistentPort(uint32(*number))
	if err != nil {
		return fail(err)
	}
	fmt.Printf("Created COM%d (companion index %d)\n", created.PortNumber, created.CompanionIndex)
	fmt.Printf("Destroy it with:  ghostcom destroy %d\n", created.CompanionIndex)
	return exitOK
}

func cmdDestroy(args []string) int {
	if len(args) < 1 {
		errf("destroy needs a companion index")
		return exitFail
	}
	var idx uint32
	if _, err := fmt.Sscanf(args[0], "%d", &idx); err != nil {
		errf("invalid companion index %q", args[0])
		return exitFail
	}
	control, err := ghostcom.OpenControl()
	if err != nil {
		return fail(err)
	}
	defer control.Close()

	if err := control.DestroyPort(idx); err != nil {
		return fail(err)
	}
	fmt.Printf("Destroyed companion index %d\n", idx)
	return exitOK
}

// cmdInstallDriver hands the driver package to pnputil.
//
// No elevation is attempted: silently re-launching elevated from a CLI
// is worse than telling the user what to run. pnputil reports access
// denied clearly enough, so the failure path only adds the context it
// lacks.
//
// Takes a path rather than downloading. A tool that fetches a kernel
// driver over the network and installs it is a supply-chain surface
// worth being deliberate about, and today's builds are test-signed and
// would not load anyway.
func cmdInstallDriver(args []string) int {
	fs := flag.NewFlagSet("install-driver", flag.ExitOnError)
	from := fs.String("from", "", "directory holding ghostcom.inf")
	fs.Parse(args)

	if !ghostcom.Supported {
		errf("%v", ghostcom.ErrUnsupportedPlatform)
		return exitUnsupported
	}

	dir := *from
	if dir == "" {
		dir = os.Getenv("GHOSTCOM_DRIVER_PATH")
	}
	if dir == "" {
		errf("no driver directory given.")
		fmt.Fprintln(os.Stderr,
			"Pass --from <dir>, or set GHOSTCOM_DRIVER_PATH, pointing at an\n"+
				"unpacked ghostcom-driver-<version>-<arch>.zip from the GitHub Release.")
		return exitFail
	}

	inf := filepath.Join(dir, "ghostcom.inf")
	if st, err := os.Stat(inf); err != nil || st.IsDir() {
		errf("no ghostcom.inf in %s", dir)
		return exitFail
	}

	fmt.Printf("Installing driver from %s\n", inf)
	fmt.Println("(requires an elevated prompt)")
	fmt.Println()

	cmd := exec.Command("pnputil", "/add-driver", inf, "/install")
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		fmt.Fprintf(os.Stderr,
			"\npnputil failed (%v).\n\nMost likely:\n"+
				"  - not running as Administrator\n"+
				"  - the driver is test-signed and this machine lacks test signing:\n"+
				"      bcdedit /set testsigning on   (reboot required)\n", err)
		return exitFail
	}
	fmt.Println("\nDriver installed. Check with: ghostcom status")
	return exitOK
}

type options struct {
	number  uint
	attach  int
	noInput bool
	format  string
	signals bool
	dtr     bool
	rts     bool
}

func cmdPassthrough(args []string) int {
	fs := flag.NewFlagSet("ghostcom", flag.ExitOnError)
	var o options
	fs.UintVar(&o.number, "number", 0, "port number to create (0 auto-assigns)")
	fs.IntVar(&o.attach, "attach", -1, "attach to an existing companion index")
	fs.BoolVar(&o.noInput, "no-input", false, "receive only")
	fs.StringVar(&o.format, "format", "raw", "raw, framed, or json")
	fs.BoolVar(&o.signals, "signals", false, "report signal changes")
	fs.BoolVar(&o.dtr, "dtr", false, "assert companion-side DTR")
	fs.BoolVar(&o.rts, "rts", false, "assert companion-side RTS")
	fs.Usage = usage
	fs.Parse(args)

	switch o.format {
	case "raw", "framed", "json":
	default:
		errf("unknown --format %q (want raw, framed or json)", o.format)
		return exitFail
	}

	if !ghostcom.Supported {
		errf("%v", ghostcom.ErrUnsupportedPlatform)
		return exitUnsupported
	}

	control, err := ghostcom.OpenControl()
	if err != nil {
		return fail(err)
	}
	defer control.Close()

	var portNumber, companionIndex uint32
	owned := o.attach < 0
	if owned {
		created, err := control.CreatePort(uint32(o.number))
		if err != nil {
			return fail(err)
		}
		portNumber, companionIndex = created.PortNumber, created.CompanionIndex
	} else {
		ports, err := control.ListPorts()
		if err != nil {
			return fail(err)
		}
		found := false
		for _, p := range ports {
			if p.CompanionIndex == uint32(o.attach) {
				portNumber, companionIndex, found = p.PortNumber, p.CompanionIndex, true
				break
			}
		}
		if !found {
			errf("no port with companion index %d; try `ghostcom list`", o.attach)
			return exitFail
		}
	}

	port, err := ghostcom.OpenPort(companionIndex, portNumber)
	if err != nil {
		return fail(err)
	}

	verb := "created"
	if !owned {
		verb = "attached to"
	}
	errf("%s COM%d (companion %d)", verb, portNumber, companionIndex)

	if o.dtr || o.rts {
		if err := port.SetSignals(o.dtr, o.rts); err != nil {
			return fail(err)
		}
		errf("asserted dtr=%v rts=%v (COM side sees DSR+DCD / CTS)", o.dtr, o.rts)
	}

	errf("passthrough - stdin -> port, port -> stdout. Ctrl-C to stop.")

	pump(port, &o)

	port.Close()
	if owned {
		if err := control.DestroyPort(companionIndex); err != nil {
			// Already reaped via the companion-close path — expected,
			// not a failure.
			errf("COM%d already released (%v)", portNumber, err)
		} else {
			errf("destroyed COM%d", portNumber)
		}
	} else {
		errf("detached from COM%d (the driver releases a port when its companion closes)", portNumber)
	}
	return exitOK
}

// ── pump ──────────────────────────────────────────────────────

type sink struct {
	mu     sync.Mutex
	format string
	out    io.Writer
}

func (s *sink) data(payload []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch s.format {
	case "raw":
		s.out.Write(payload)
	case "framed":
		var hdr [5]byte
		hdr[0] = kindData
		binary.LittleEndian.PutUint32(hdr[1:], uint32(len(payload)))
		s.out.Write(hdr[:])
		s.out.Write(payload)
	default: // json
		rec := map[string]any{"t": "data", "len": len(payload), "hex": hex.EncodeToString(payload)}
		b, _ := json.Marshal(rec)
		s.out.Write(append(b, '\n'))
	}
}

func (s *sink) signal(state *ghostcom.SignalState) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch s.format {
	case "raw":
		// stdout stays pure data; the caller logs to stderr instead.
	case "framed":
		// MarshalBinary, not encoding/binary: the struct carries
		// unexported padding to match the driver's C layout, and
		// binary.Write panics on that.
		payload, err := state.MarshalBinary()
		if err != nil {
			errf("marshalling signal: %v", err)
			return
		}
		var hdr [5]byte
		hdr[0] = kindSignal
		binary.LittleEndian.PutUint32(hdr[1:], uint32(len(payload)))
		s.out.Write(hdr[:])
		s.out.Write(payload)
	default: // json
		rec := map[string]any{
			"t":        "signal",
			"seq":      state.SequenceNumber,
			"changed":  ghostcom.ChangedNames(state.ChangedMask),
			"baud":     state.BaudRate,
			"dataBits": state.DataBits,
			"parity":   ghostcom.ParityName(state.Parity),
			"stopBits": ghostcom.StopBitsName(state.StopBits),
			"dtr":      state.DtrState != 0,
			"rts":      state.RtsState != 0,
			"break":    state.BreakState != 0,
			"waitMask": state.WaitMask,
		}
		b, _ := json.Marshal(rec)
		s.out.Write(append(b, '\n'))
	}
}

func pump(port *ghostcom.Port, o *options) {
	sk := &sink{format: o.format, out: os.Stdout}
	signalsOnStdout := o.format != "raw"
	watchSignals := o.signals || signalsOnStdout

	var stop atomic.Bool
	var wg sync.WaitGroup

	reader, err := port.Reader()
	if err != nil {
		errf("%v", err)
		return
	}
	defer reader.Close()

	wg.Add(1)
	go func() {
		defer wg.Done()
		buf := make([]byte, 64*1024)
		for !stop.Load() {
			n, err := reader.Read(buf)
			if err != nil {
				errf("read stopped: %v", err)
				return
			}
			if n == 0 {
				return // EOF, or cancelled during shutdown
			}
			sk.data(buf[:n])
		}
	}()

	if watchSignals {
		watcher, err := port.Watcher()
		if err != nil {
			errf("%v", err)
		} else {
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer watcher.Close()
				for !stop.Load() {
					state, err := watcher.Wait()
					if err != nil {
						errf("signal watch stopped: %v", err)
						return
					}
					if state == nil {
						return // cancelled during shutdown
					}
					if signalsOnStdout {
						sk.signal(state)
					} else {
						errf("signal %s", state.Summary())
					}
				}
			}()
		}
	}

	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()

	if o.noInput {
		// Receive-only: there is no stdin to end the session, so wait on
		// the workers. Stopping here would exit immediately and receive
		// nothing.
		errf("--no-input, receive only - Ctrl-C to stop.")
		<-done
		return
	}

	writer, err := port.Writer()
	if err != nil {
		errf("%v", err)
		return
	}
	defer writer.Close()

	buf := make([]byte, 64*1024)
	for {
		n, err := os.Stdin.Read(buf)
		if n > 0 {
			if err := writer.Write(buf[:n]); err != nil {
				errf("write failed: %v", err)
				break
			}
		}
		if err != nil {
			break // stdin closed
		}
	}

	// A lone CancelIO races a reader that has not yet issued its read:
	// nothing would be pending, and the read that follows would block
	// forever. Set the flag AND keep cancelling until the workers stop.
	stop.Store(true)
	for {
		select {
		case <-done:
			return
		default:
			port.CancelIO()
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// ── helpers ───────────────────────────────────────────────────

func printVersion(v ghostcom.VersionInfo) {
	fmt.Printf("driver:    %d.%d.%d\n", v.Major, v.Minor, v.Patch)
	fmt.Printf("protocol:  %d.%d (this build expects %d.x)\n",
		v.ProtocolMajor, v.ProtocolMinor, ghostcom.ProtocolVersionMajor)
}

func yesNo(v uint32) string {
	if v != 0 {
		return "yes"
	}
	return "no"
}

func fail(err error) int {
	errf("%v", err)
	return exitNoDriver
}
