# Linux & macOS Implementation Plans

**Status:** Planned — not yet implemented. The `PortBackend` trait in
`addon/src/platform/mod.rs` defines the contract. Linux and macOS modules
exist as stubs with `compile_error!` guards.

## Goals

Add Linux and macOS backends that present a "native-looking" virtual serial
port to external applications, with all data and serial-control metadata
mocked out to the same JavaScript API currently used on Windows
(`VirtualPort` with `stream`, `signals`, `setSignals()`, and `signal`/
`com-open`/`com-close` events).

**Success criteria** for a platform backend:

1. An external application (Arduino IDE, `minicom`, `screen`, `socat`,
   `pyserial`, etc.) can discover and open the port using the platform's
   standard serial-device conventions.
2. Bytes written to the external side are delivered to the JS `stream`
   callback, and vice versa.
3. Changes to baud rate, line config, and modem-control lines on the
   external side trigger `signal` events in JS with the correct
   `changedMask` bits.
4. `VirtualPort.setSignals({ dtr, rts })` produces the expected
   DTR→DSR+DCD, RTS→CTS crossover on the external side.
5. `VirtualPort.destroy()` and process exit leave no orphaned devices.

## Shared Architecture

All three backends share:

- **`crate::wire`** — protocol structs (`GcomSignalState`,
  `GcomCreatePortResponse`, etc.). Platform-neutral by design.
- **`crate::platform::PortBackend`** — the trait every backend implements.
- **`crate::{control, port, signals, stream}`** — the napi-facing layer.
  These files call `Backend::*` functions and do not contain any
  platform-specific code.
- **TypeScript in `src/`** — untouched by the port. The user-facing API
  stays identical across platforms.

A new backend implements `PortBackend for <Platform>Backend` and provides
the `Handle` + `IoContext` associated types appropriate for its OS.

Anything that cannot be done faithfully (e.g. per-byte parity-error
visibility on a Linux PTY master) should be **documented as a
platform-specific caveat** rather than silently lying in the signal state.

---

## Linux

### Recommended approach: userspace PTY, no kernel module

The simplest approach that hits the success criteria. Defer the kernel
module to v2.

**Architecture:**

```
External app                   Node.js / Bun process
────────────                   ─────────────────────
open("/dev/ttyGCOM0") ──┐
                        │ symlink
                        ▼
/dev/pts/17 (slave)    ◄───────►   master fd (ptm)
  │                                  │
  ▼                                  ▼
(POSIX tty layer: baud,        Backend::read_blocking
 termios, modem lines,         Backend::write_blocking
 TIOCMIWAIT)                   Backend::wait_signal_change_blocking
```

### Backend mapping

| PortBackend method | Linux implementation |
|---|---|
| `Handle` | `RawFd` (master fd) wrapped in `Copy + Send + Sync`. Control handle is a separate fd — probably to a `/var/run/ghostcom.sock` registry socket, or a `0` sentinel if we do per-process state. |
| `IoContext` | Per-thread state for the blocking helpers (none needed beyond the fd today). |
| `StopSignal` | An `eventfd` (or a self-pipe). `request_stop` writes to it; the blocking helpers `poll` on it alongside the real fd. Level-triggered: never drain it. |
| `open_control` | Connect to the control socket, or return a sentinel handle for per-process mode. |
| `open_companion(idx)` | Look up the master fd by companion index in the registry. |
| `create_port(port_number)` | `posix_openpt(O_RDWR \| O_NOCTTY)` → `grantpt()` → `unlockpt()` → `ptsname_r()`. Then `symlink(pts_name, "/dev/ttyGCOM<N>")` (requires root or a setuid helper, or we use `/run/ghostcom/ttyGCOM<N>` in a user-writable location). Store {port_number, companion_index, master_fd, pts_path} in the registry. |
| `destroy_port(idx)` | Close master fd, `unlink()` symlink, remove from registry. |
| `list_ports` | Walk the registry. |
| `get_version` | Return a fixed version string; protocol major = 1. |
| `get_signals` | Snapshot via `tcgetattr()` (termios → baud/data/stop/parity) + `ioctl(TIOCMGET)` (modem lines) + `ioctl(TIOCGPKT)` for packet-mode info. |
| `set_signals(dtr, rts)` | `ioctl(TIOCMSET)` with DTR/RTS bits. Note crossover is handled in *userspace*: we map the caller's DTR → our master's reported DSR, etc., at the `signal` event boundary rather than in the kernel. |
| `wait_signal_change_blocking` | `poll()` on master fd + wakeup-pipe. On master readable (from slave-side TCSETS or modem change), re-snapshot and diff; synthesize `changed_mask`. Alternatively `ioctl(TIOCMIWAIT, CTS\|DSR\|RI\|DCD)` in a thread + termios watcher in another. |
| `read_blocking` | `read()` on master fd, interruptible via the wakeup pipe (use `ppoll` with the pipe). |
| `write_blocking` | `write()` on master fd. |
| `request_stop` | `write()` to the eventfd / pipe. |

### The `/dev/ttyGCOM<N>` discoverability question

External apps find serial ports by path. Two options:

1. **Symlink under `/dev/`**: needs root. Acceptable if users are OK with
   `sudo` or we ship a udev rule. Matches how real drivers appear.
2. **Path under `/run/ghostcom/` or `$XDG_RUNTIME_DIR/ghostcom/`**: no root
   needed, but users must pass the full path to their external app.

Recommendation: default to option 2 (no root), but make option 1 available
via a `--install-udev` setup command that drops a udev rule allowing the
creating user to make `/dev/ttyGCOM*` symlinks. `/dev/serial/by-id/ghostcom-*`
style paths are also possible with the udev rule.

### Signal fidelity — what Linux PTYs give us vs. Windows IRPs

| Signal field | Windows fidelity | Linux PTY fidelity |
|---|---|---|
| `baud_rate` | Exact | Exact (`cfgetospeed`) |
| `data_bits` / `stop_bits` / `parity` | Exact | Exact (`termios c_cflag`) |
| `dtr_state` / `rts_state` | Exact | Exact (`TIOCMGET`) |
| `break_state` | Exact | Approximate — slave-side `tcsendbreak` is visible via `POLLPRI`, but duration is coarser |
| `control_handshake` / `flow_replace` | Exact (SERIAL_HANDFLOW) | Approximate — `termios c_iflag IXON/IXOFF` + `c_cflag CRTSCTS`, but the Windows bitmask has finer granularity |
| `xon_char` / `xoff_char` | Exact | Exact (`c_cc[VSTART/VSTOP]`) |
| Other special chars | Exact | Partial — Linux `c_cc` uses a different index table |
| `wait_mask` (`WaitCommEvent`) | Exact | Not applicable — there is no equivalent on Linux. Report as `0` or a conservative superset. |
| `com_open` / `com_close` | Exact | Derivable — watch `POLL_ERR`/`POLLHUP` on master. Slave-close → `POLLHUP`. Slave-open → no direct signal; we can detect first `TCSETS` from the slave side as a proxy. |

`changed_mask` is synthesized by diffing the previous snapshot against the
current one after each wakeup.

### Cancellation

The wakeup-pipe pattern: each `IoContext` holds a `pipe2(O_CLOEXEC)` pair.
`read_blocking` and `wait_signal_change_blocking` use `ppoll(fds, ...)` with
both the target fd and the stop fd. `request_stop` writes one
byte to the pipe write-end (from any thread). The poll wakes up, the helper
returns `IoOutcome::Cancelled`.

### Privilege model

- Default (no `sudo`): runtime dir symlinks, no `/dev/ttyGCOM*`.
- With one-time `sudo ghostcom install-udev`: drop a udev rule that allows
  the invoking user's group to create `/dev/ttyGCOM*` symlinks.
- Never require sudo at runtime.

### v2: Custom char device kernel module

Once the PTY version is stable and we hit the fidelity ceiling, consider a
small char-device kmod along the lines of `tty0tty`:

- Full `termios` fidelity, including parity framing errors
- Real ring buffers matching the Windows driver's design
- `IOCTL_GCOM_*` codes as a strict analogue of the Windows driver
- DKMS packaging for distro install

This would reuse almost none of the userspace code but would share the
`crate::wire` structs, so the addon is ready for it.

---

## macOS

### Recommended approach: userspace PTY + launch daemon for discoverability

Kexts are effectively dead on modern macOS (SIP, notarisation, Apple
approval). DriverKit's `IOSerialDriverKit` doesn't cleanly support virtual
ports created from userspace. The PTY approach is the only practical path.

**Architecture:** same master/slave PTY pair as Linux, but with two extra
wrinkles:

1. `ptsname()` returns paths like `/dev/ttys042`. Apple-signed serial-aware
   apps look for `/dev/cu.*` or `/dev/tty.*`. We must present a
   discoverable symlink.
2. Some apps enumerate via `IORegistryEntryCreateCFProperties` filtering
   for `IOSerialBSDClient`. PTY slaves **do not appear in IORegistry**.
   Those apps will not see the port regardless of symlinks. Document this.

### Backend mapping

Near-identical to Linux, with these deltas:

| Step | macOS-specific |
|---|---|
| `create_port` | `posix_openpt` + `grantpt` + `unlockpt` + `ptsname`, then create a symlink in `/dev/cu.GhostCOM<N>` (and optionally `/dev/tty.GhostCOM<N>`). Requires root, so creation happens via a privileged helper tool. |
| `destroy_port` | Remove symlinks, close master. |
| `wait_signal_change_blocking` | `kqueue` with `EVFILT_READ` on master, `EVFILT_USER` for the wakeup side. Same diff-based change detection as Linux. |
| `request_stop` | Trigger the `EVFILT_USER` event (or write the self-pipe). |
| `get_signals`/`set_signals` | `termios` + `TIOCMGET`/`TIOCMSET` — the same Unix APIs work on macOS. |

### Privileged symlink helper

macOS's System Integrity Protection restricts who can touch `/dev/`. The
cleanest pattern:

1. Ship a small `ghostcom-helper` binary.
2. On first port creation, prompt for admin password once (via
   `SMJobBless` or the newer `SMAppService`) to install the helper as a
   launchd daemon running as root.
3. The daemon listens on a Unix socket; the addon sends
   `create_symlink(pts_path, "/dev/cu.GhostCOM<N>")` requests and cleans
   them up on disconnect.

Alternative: require the user to run their Node process with
`sudo` — acceptable for development, not for production apps.

### Caveats to document

- Apps that enumerate exclusively through IOKit/IORegistry (some
  commercial/Apple-signed tools) will **not** discover GhostCOM ports.
  Apps that open by path (the vast majority — Arduino IDE, CoolTerm,
  screen, socat, pyserial, serialport npm, esptool, …) will work fine.
- Signal fidelity: same limitations as Linux (see table above). The
  `wait_mask` field has no macOS analogue.
- `com_open` / `com_close` are observable via `POLLHUP` on the master,
  but there's no equivalent to Windows' explicit `IRP_MJ_CREATE` trace.

---

## Phased rollout plan

### Phase 0 — trait + stubs ✅ DONE

- `PortBackend` trait in `addon/src/platform/mod.rs`
- Windows impl extracted into `addon/src/platform/windows/`
- Linux/macOS stubs with `compile_error!`
- Shared `wire.rs` protocol structs
- `package.json` still `"os": ["win32"]` until at least one Unix backend ships

### Phase 1 — Linux userspace PTY backend

Target: 1–2 weeks.

- Implement `PortBackend for LinuxBackend` using `nix` crate
- Per-process port registry (no daemon/socket yet)
- Symlinks under `$XDG_RUNTIME_DIR/ghostcom/` (no root required)
- TIOCMIWAIT-based signal change notification + termios diffing
- Port the integration test suite to Linux — it should require no changes
- Remove `"os": ["win32"]` constraint, add Linux to `napi.targets`
- Update README with Linux quickstart

### Phase 2 — macOS userspace PTY backend

Target: 2–3 weeks after Phase 1.

- Implement `PortBackend for MacosBackend` using `nix` crate (kqueue
  instead of ppoll)
- Privileged helper for `/dev/cu.GhostCOM<N>` symlinks (optional; default
  to `$TMPDIR/ghostcom/` paths)
- Document the IOKit enumeration caveat prominently
- Add aarch64-apple-darwin + x86_64-apple-darwin to `napi.targets`

### Phase 3 — cross-platform control daemon (optional)

If multiple Node processes need to share a view of virtual ports
(matching the Windows driver's kernel-singleton behaviour), replace
per-process registries with a small daemon over a Unix socket.

### Phase 4 — Linux kernel module (optional)

If signal fidelity becomes a blocker for real use cases, write a
`tty0tty`-style char-device module and add a `LinuxKmodBackend` that
switches to it when available, falling back to PTY otherwise.

---

## Open questions

1. **Is per-process port state OK?** Windows gives us a kernel-singleton
   view — `listPorts()` shows all ports in the system. Userspace Unix
   backends default to per-process. This is a semantic change that some
   users may care about. Decision needed before Phase 1 ships.

2. **Where do port numbers come from?** Windows auto-assigns via the
   COM port registry. On Linux/macOS our "port number" is essentially
   cosmetic — it's just part of the symlink name. We could re-use the
   same auto-assign logic (lowest free integer) or drop the concept.

3. **How do we handle a `VirtualPort` that the external app has already
   opened, when the Node process crashes?** Windows cleans up via the
   driver's file-object tracking. Userspace PTYs get cleaned up by
   kernel on master fd close, but the symlink is orphaned. A daemon
   would fix this; per-process without daemon means dangling symlinks
   until reboot or manual cleanup.

4. **Should `wait_mask` be removed from `GcomSignalState` instead of
   faked on non-Windows?** It's a Windows `WaitCommEvent` concept with
   no Unix analogue. Current plan: report `0` and document the gap.

5. **FUSE-based virtual `/dev` entries?** Would sidestep the sudo
   requirement for symlinks, but FUSE in `/dev` is unusual and may
   confuse some consumers. Parking as not recommended.
