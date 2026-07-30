# GhostCOM

Virtual COM port creation on Windows — a KMDF kernel driver plus a
binding for every language that wants to drive it.

Create fake serial ports that appear as real COM ports to the operating
system. External applications open and use them as if they were physical
serial devices, while your code controls the other end through a
high-performance duplex stream.

## Repository layout

This is a monorepo. One kernel driver is shared by every binding; each
binding is a self-contained, independently publishable package.

| Package | Registry | Status | Description |
|---------|----------|--------|-------------|
| [`src/driver`](src/driver/) | — | Shipped | KMDF kernel driver. Shared infrastructure, not published on its own. |
| [`src/node`](src/node/) | npm — `ghostcom` | Shipped | Node.js / Bun binding: Rust napi-rs addon + TypeScript API. |
| [`src/rust`](src/rust/) | crates.io — `ghostcom` | Skeleton | Pure-Rust crate. Protocol definitions today; full API being extracted from the Node addon. |

Planned: `src/python/`, `src/csharp/`.

Supporting directories:

| Path | What |
|------|------|
| `scripts/` | Build orchestration, driver install/uninstall, test runner, Allure reporting |
| `plans/` | Design documents and in-flight work plans |

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Your Application (Node.js / Bun / Rust / …)                │
│                                                             │
│  const port = await createPort({ portNumber: 10 });         │
│  port.stream.pipe(port.stream);  // echo                    │
│  port.on("signal", (s) => console.log(s.baudRate));         │
└──────────────┬──────────────────────────┬───────────────────┘
               │ Duplex stream            │ Signal events
               ▼                          ▼
┌─────────────────────────────────────────────────────────────┐
│  Language binding  (src/node, src/rust, …)                  │
│  Overlapped I/O threads + runtime-native callbacks          │
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │  PortBackend trait (platform-neutral)                 │  │
│  │    ├── WindowsBackend  (KMDF, shipped)                │  │
│  │    ├── LinuxBackend    (planned — PTY-based)          │  │
│  │    └── MacosBackend    (planned — PTY + launchd)      │  │
│  └───────────────────────────────────────────────────────┘  │
└──────────────┬──────────────────────────┬───────────────────┘
               │ ReadFile/WriteFile       │ DeviceIoControl
               ▼                          ▼
┌─────────────────────────────────────────────────────────────┐
│  KMDF Kernel Driver  (src/driver)                           │
│  \\.\GCOM<N>           ←──ring buffers──→  \\.\COM<N>       │
│  (companion device)     (signal state)     (serial port)    │
└──────────────────────────────────────────┬──────────────────┘
                                           │
                                           ▼
                              External application
                              (PuTTY, firmware tools, etc.)
```

The Node addon is organised around a `PortBackend` trait (in
[`src/node/addon/src/platform/mod.rs`](src/node/addon/src/platform/mod.rs))
so that the Windows KMDF path is just one implementation of a
platform-neutral contract. See
[`plans/linux-macos-implementation.md`](plans/linux-macos-implementation.md)
for the design of the Linux and macOS backends.

### Protocol

[`src/driver/src/ioctls.h`](src/driver/src/ioctls.h) is the **canonical**
definition of the IOCTL protocol. Every binding mirrors it — the Rust
copies live in `src/node/addon/src/wire.rs` and `src/rust/src/wire.rs`.
Any change must be applied to all of them, and an incompatible change
must bump `GCOM_PROTOCOL_VERSION_MAJOR`.

## Getting started

Most users want a published package, not this repo:

```bash
npm install ghostcom      # Node.js / Bun
cargo add ghostcom        # Rust (protocol definitions only, for now)
```

### Building from source

Prerequisites:

1. **Visual Studio 2022** with "Desktop development with C++"
2. **Windows SDK** (included with VS)
3. **Windows Driver Kit (WDK)** — [download](https://learn.microsoft.com/en-us/windows-hardware/drivers/download-the-wdk)
4. **Rust toolchain** — [rustup](https://rustup.rs/), plus `rustup target add x86_64-pc-windows-msvc`
5. **Bun** — [bun.sh](https://bun.sh)
6. **Test signing enabled**:
   ```powershell
   bcdedit /set testsigning on   # reboot required
   ```

Then:

```bash
bun install                 # workspace install
bun run build               # driver + node + rust
bun run install:driver      # requires Administrator
bun run test
```

### Build commands

All root scripts delegate to [`scripts/build.ts`](scripts/build.ts);
run `bun run scripts/build.ts help` for the full list.

| Command | What it does |
|---------|--------------|
| `bun run build` | Build everything: driver, then node, then rust |
| `bun run build:driver` | Build + self-sign the KMDF driver |
| `bun run build:node` | Build the napi addon and compile TypeScript |
| `bun run build:rust` | Build the pure-Rust crate |
| `bun run stage:driver` | Copy signed driver binaries into each package's `driver/` |
| `bun run pack:node` | Stage driver, build, and `npm pack` `src/node` |
| `bun run pack:rust` | Stage driver and `cargo package` `src/rust` |
| `bun run install:driver` | Install the built driver on this machine |
| `bun run uninstall:driver` | Remove the driver from this machine |
| `bun run test` | Run the full suite via `scripts/run-tests.ts` |
| `bun run typecheck` | Typecheck all TypeScript packages |
| `bun run clean` | Remove all build artifacts |

Each package is also buildable on its own — `cd src/node && bun run
build` is exactly what a single-binding release pipeline would call.

## Driver distribution

The driver is **not** published as its own package. Each binding bundles
signed driver binaries for the architectures it supports:

1. CI builds the driver for x64 and ARM64 via MSBuild
2. CI submits it for EV code signing (Azure SignTool + Key Vault, or
   Microsoft attestation signing)
3. `bun run stage:driver` copies the signed artifacts into each
   package's `driver/{x64,arm64}/`
4. Each package's manifest ships those files — `files` for npm,
   `include` for Cargo

Those `driver/` directories are gitignored; they exist only during a
build or publish.

### Signing

For development the driver is self-signed and requires test signing
mode. For production distribution:

1. Obtain an EV code signing certificate
2. Run the driver through Microsoft's [Hardware Lab Kit (HLK)](https://learn.microsoft.com/en-us/windows-hardware/test/hlk/)
3. Submit for [attestation signing](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-attestation) via the Hardware Dev Center

A UMDF v2 port, which needs only standard Authenticode signing, is an
alternative worth considering.

## Roadmap

GhostCOM currently ships a **Windows-only** kernel-mode implementation.
The Rust addon is already factored around a `PortBackend` trait, so
adding Unix backends is a matter of implementing the trait rather than
refactoring the napi or TypeScript layers.

- **Linux** (planned) — userspace PTY-based backend with `TIOCMIWAIT` for
  modem-line change notification. No kernel module required for the first
  version; a `tty0tty`-style char-device module is a later option for
  strict `termios` fidelity.
- **macOS** (planned) — userspace PTY backend with a privileged helper
  daemon to create discoverable `/dev/cu.GhostCOM<N>` symlinks. Kernel
  extensions are explicitly **not** on the roadmap due to Apple's
  deprecation of kexts.
- **More bindings** — Python and C# packages, each bundling the same
  signed driver.

Full design, tradeoffs, and phased rollout plan live in
[`plans/linux-macos-implementation.md`](plans/linux-macos-implementation.md).

## Development notes

- [`ATTEMPTS.md`](ATTEMPTS.md) — institutional memory for driver work.
  **Read it before making driver changes.** Kernel development here
  involves frequent reboots and easily-repeated mistakes.
- [`ISSUES.md`](ISSUES.md) — known issues and their status
- [`REVIEW.md`](REVIEW.md) — audit findings and the phased action plan
- [`TODO.md`](TODO.md) — outstanding work

## License

MIT
