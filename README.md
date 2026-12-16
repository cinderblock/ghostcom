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
| [`driver`](driver/) | — | Shipped | KMDF kernel driver. Shared infrastructure, not published on its own. |
| [`node`](node/) | npm — `ghostcom` | Shipped | Node.js / Bun binding: Rust napi-rs addon + TypeScript API. |
| [`rust`](rust/) | crates.io — `ghostcom` | Complete | Pure-Rust crate + the `ghostcom` CLI. Full protocol coverage. |
| [`python`](python/) | PyPI — `ghostcom` | Complete | Pure-ctypes binding + CLI. No compiled extension, so one universal wheel. |
| [`go`](go/) | Go modules | Complete | Pure-Go binding + CLI. No cgo and no module dependencies. |

Nothing has been published to any registry yet; "Shipped" above means
"works from a source checkout". The bindings no longer bundle the
driver, so only the **driver asset** is blocked on code signing — the
language packages are publishable as soon as the registry names are
secured. Publishing happens exclusively from CI; see
[Releasing](#releasing).

Planned but **not started** — no code exists for these: `csharp/`.

### Where OS-specific code lives

`driver/` partitions by operating system as directories, because a
kernel-level component is inherently OS-specific. The bindings do
**not** mirror that scheme — each uses its own toolchain's mechanism:

| Package | OS-specific code | Mechanism |
|---------|------------------|-----------|
| [`driver/`](driver/) | `windows/` | directory per OS |
| [`node/addon/`](node/addon/) | `src/platform/{windows,linux,macos}/` | `#[cfg(target_os)]` |
| [`rust/`](rust/) | `src/sys/{windows,unsupported}.rs` | `#[cfg(target_os)]` |
| [`python/`](python/) | `_win.py` | `sys.platform` check |
| [`go/`](go/) | `device_windows.go`, `device_other.go` | filename build tags |

A uniform `<lang>/{windows,linux,darwin}/` was considered and rejected:
it fights Cargo (crate sources must live under `src/`), Python (the
package directory has to be importable) and Go (a directory is a
*package*, not a platform variant). Note also that Go spells it
`darwin` while Rust and the Node addon spell it `macos` — each is its
toolchain's own term, not an inconsistency to reconcile.

There is deliberately no `driver/darwin/`: kexts are effectively dead on
modern macOS, so macOS support is planned as a userspace PTY backend
inside the bindings. A `driver/linux/` may appear eventually — see
[`plans/linux-macos-implementation.md`](plans/linux-macos-implementation.md).

### Why the bindings have no compiled artifacts

The Python and Go bindings are deliberately *pure* — ctypes over Win32
and `syscall`+`LazyDLL` respectively, with no C extension and no cgo.
All any binding does is `DeviceIoControl` against a device the driver
already published, so a compiled binding would drag in a build matrix
(Python version × ABI × arch; cgo toolchains) for nothing. Pure means
**one universal artifact each**, and ARM64 comes free. The driver is the
only architecture-specific piece, and the only thing needing signing.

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
│  Language binding  (node, rust, python, go)                 │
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
│  KMDF Kernel Driver  (driver/windows)                       │
│  \\.\GCOM<N>           ←──ring buffers──→  \\.\COM<N>       │
│  (companion device)     (signal state)     (serial port)    │
└──────────────────────────────────────────┬──────────────────┘
                                           │
                                           ▼
                              External application
                              (PuTTY, firmware tools, etc.)
```

The Node addon is organised around a `PortBackend` trait (in
[`node/addon/src/platform/mod.rs`](node/addon/src/platform/mod.rs))
so that the Windows KMDF path is just one implementation of a
platform-neutral contract. See
[`plans/linux-macos-implementation.md`](plans/linux-macos-implementation.md)
for the design of the Linux and macOS backends.

### Keeping the bindings in sync

Three separate mechanisms, because three different things can drift:

| What drifts | Guard | When it fires |
|-------------|-------|---------------|
| Wire struct layout vs `ioctls.h` | size assertions in every binding | Rust: **compile** time. Python/Go: import/init |
| API surface across bindings | [`scripts/check-api-parity.ts`](scripts/check-api-parity.ts) | CI (`api-parity` job) |
| CLI subcommands across bindings | same script | CI |

`bun run scripts/check-api-parity.ts` introspects Python and Go for
real (`dir()` and `go doc`), and reads Rust's public surface from
source since it has no stable runtime introspection.

**Node is deliberately outside the parity check.** Its API predates the
others and is event-driven — `createPort()` returning an
EventEmitter-backed `VirtualPort` — which is idiomatic for the runtime
and not a shape the others should be forced into. Rust, Python and Go
were built to mirror each other, so only those three are held to it.

### Protocol

[`driver/windows/src/ioctls.h`](driver/windows/src/ioctls.h) is the **canonical**
definition of the IOCTL protocol. Every binding mirrors it — the Rust
copies live in `node/addon/src/wire.rs` and `rust/src/wire.rs`.
Any change must be applied to all of them, and an incompatible change
must bump `GCOM_PROTOCOL_VERSION_MAJOR`.

## Getting started

Nothing is on a registry yet, so building from source is currently the
only option. The intended entry points are:

```bash
npm install ghostcom                              # Node.js / Bun
pip install ghostcom                              # Python
cargo add ghostcom                                # Rust
go get github.com/cinderblock/ghostcom/go         # Go
```

plus the driver, installed once per machine from the GitHub Release.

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

`bun run test` covers the Node binding. The Rust, Python and Go bindings
each have driver-backed tests of the same scenarios, including devnode
cleanup and port reaping on process exit
([`rust/tests/driver.rs`](rust/tests/driver.rs),
[`python/tests/test_driver.py`](python/tests/test_driver.py),
[`go/driver_test.go`](go/driver_test.go)); they are opt-in (`cargo test
-- --ignored`, `GHOSTCOM_DRIVER_TESTS=1`, `go test -tags driver`) and CI's
`driver-tests` job runs all of them in a throwaway VM.

### Build commands

All root scripts delegate to [`scripts/build.ts`](scripts/build.ts);
run `bun run scripts/build.ts help` for the full list.

| Command | What it does |
|---------|--------------|
| `bun run build` | Build everything: driver, then every binding |
| `bun run build:driver` | Build + test-sign the KMDF driver (x64) |
| `bun run build:driver -- -Platform ARM64` | Same, for ARM64 |
| `bun run build:node` | Build the napi addon and compile TypeScript |
| `bun run build:rust` | Build the pure-Rust crate |
| `bun run build:python` | Import-check the Python binding (runs its size assertions) |
| `bun run build:go` | Build and vet the Go binding |
| `bun run stage:driver` | Copy driver binaries into each package's `driver/` (does not sign) |
| `bun run pack:node` | Stage driver, build, and `npm pack` `node` |
| `bun run pack:rust` | Stage driver and `cargo package` `rust` |
| `bun run pack:python` | Stage driver and build a wheel + sdist |
| `bun run pack:go` | Cross-build `go` for every claimed target |
| `bun run install:driver` | Install the built driver on this machine |
| `bun run uninstall:driver` | Remove the driver from this machine |
| `bun run clean:ghostcom` | Diagnose and clear leaked GhostCOM state — see below |
| `bun run test` | Run the full suite via `scripts/run-tests.ts` |
| `bun run typecheck` | Typecheck all TypeScript packages |
| `bun run clean` | Remove all build artifacts |

Building for ARM64 additionally needs the Visual Studio component
**"MSVC v143 - VS 2022 C++ ARM64/ARM64EC build tools"** and the WDK's
ARM64 libraries. `build-driver.ps1` checks for both up front and names
whichever is missing rather than failing deep inside MSBuild.

If `bun run build:driver` fails at the signing step with *"A drive with the
name 'Cert' does not exist"*, your certificates are fine; only the
Bun-spawned PowerShell is affected (see [ISSUES.md](ISSUES.md)). Run the
script directly instead, which builds, signs and catalogs:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-driver.ps1
```

### Cleaning up leaked state

```powershell
bun run clean:ghostcom -- -Report      # explain what leaked, change nothing
bun run clean:ghostcom                 # clean it, asking why it was needed
```

Creating a port and destroying it should leave nothing behind, so
**anything this finds is a bug** — in the driver's lifecycle, in a
binding's shutdown path, or in the install tooling. The one legitimate
use is `-Uninstall`, where leftovers are expected.

It therefore diagnoses before it deletes: every finding gets a probable
cause, the evidence for it, and the time the leak happened (read from the
devnode's registry key). A report lands in `diagnostics/` for attaching to
a bug report. Nothing is uploaded anywhere. Findings that match a bug
already tracked in [`ISSUES.md`](ISSUES.md) are labelled as such and don't
ask you to file anything.

The layer that matters most is the **COM Name Arbiter** (`ComDB`): a
leftover devnode keeps its COM-number reservation, and that namespace is
only 256 numbers wide. There is a known open bug where a *clean*
create/destroy leaks one — see ISSUES.md, "Destroying a port leaves its
PnP devnode and ComDB claim behind".

### Pre-built binaries

You don't have to build anything to try it:

- **Every push** — CI builds the addon and driver for x64 and ARM64 and
  uploads them as workflow artifacts. Open the run under the Actions
  tab and download from the Artifacts section. Requires a GitHub login;
  expires after 14 days.
- **Tagged releases** — pushing a `v*` tag drafts a GitHub Release with
  `ghostcom-<tag>-x64.zip` and `ghostcom-<tag>-arm64.zip`, each holding
  the addon and driver for that architecture, plus `SHA256SUMS.txt`.
  Public and permanent.

> The driver in those bundles is **test-signed** and will not load
> without `bcdedit /set testsigning on`. The addon `.node` files need no
> signing and work as-is. See [Signing](#signing).

Each package is also buildable on its own — `cd node && bun run
build` is exactly what a single-binding release pipeline would call.

### Trying it from the command line

The Rust crate ships a small standalone binary, handy for poking at a
port without writing any code:

```bash
cd rust && cargo build --release --features cli

ghostcom status                  # is the driver loaded?
ghostcom list                    # active virtual ports
ghostcom --number 53             # create COM53, then pipe stdin <-> port
ghostcom --number 53 --signals   # ...and log baud/DTR/RTS changes to stderr
ghostcom --number 53 --format json   # data + signals as one JSON stream
```

stdout carries port bytes only (status and, in raw mode, signals go to
stderr), so `ghostcom --number 53 > capture.bin` records exactly what
the external application sent. See
[`rust/README.md`](rust/README.md).

### Choosing the COM number

The COM number is fixed when the port is created — `createPort({
portNumber: N })`, or `--number` / `--port-number` in the CLIs. Omit it
and the driver picks the lowest free number.

**A port cannot be renumbered afterwards.** There is no rename API, and
GhostCOM ports have no **Port Settings** tab in Device Manager, so no
Advanced → COM Port Number dialog either. That is a consequence of the
null-service PDO design — the Port Settings page comes from the Ports
class installer, which doesn't attach it to a device with no function
driver. (The same reason the General tab says *"No drivers are installed
for this device"*, which is expected, not a fault.) To change a number,
destroy the port and create a new one.

This isn't planned, simply because nobody has needed it — but it is a
real gap, so **please open an issue** if you want renumbering, whether as
an API/CLI operation, as Device Manager support, or both. Design notes
and measured evidence are in
[`plans/com-number-decoupling.md`](plans/com-number-decoupling.md).

## Driver distribution

**The driver is installed once per machine, and no binding bundles it.**

It is a kernel-mode, administrator-installed, system-wide singleton —
exactly one copy, shared by every binding. Shipping a copy inside each
npm / PyPI / crates package would mean four copies of one file the user
still has to install by hand, version skew whenever they disagree, and
four things to code-sign instead of one. Go settles the argument: `go
get` fetches source from a VCS tag, so a Go module physically cannot
carry a gitignored build artifact.

So the driver ships as its own asset on the GitHub Release, and each
binding locates whatever is installed, negotiating compatibility through
the protocol major version rather than by shipping matched bytes.

```
ghostcom-driver-<tag>-x64.zip     ← install this once, as Administrator
ghostcom-driver-<tag>-arm64.zip
```

| Step | Status |
|------|--------|
| Build the driver for x64 via MSBuild | Working |
| Build for ARM64 | Wired up (vcxproj + CI matrix); needs the MSVC ARM64 toolset locally |
| **Sign for distribution** | **Not set up** — see below |
| `bun run stage:driver` assembles `dist/driver/<arch>/` | Working |
| Release workflow zips it per architecture | Working |

Bindings find driver *files* (for the install step only) via
`GHOSTCOM_DRIVER_PATH`, or from the build tree in a checkout — see
`findDriverPackage()` / `find_driver_package()`. To ask whether the
driver is actually usable, call `isDriverInstalled()` instead.

> Only the driver asset is blocked on signing. The language packages no
> longer contain a driver, so they are publishable as soon as the
> registry names are secured.

### Signing

**Current state: development only.** `scripts/build-driver.ps1` creates
a throwaway self-signed certificate (`GhostCOMTestCert`) and signs the
`.sys` and `.cat` with it. That binary loads only on a machine with:

```powershell
bcdedit /set testsigning on   # reboot required; Secure Boot must be OFF
```

CI does the same with a throwaway cert whose private key never leaves
the runner, which proves the driver is well-formed and signable —
nothing more. Only the public half is exported, so CI's `driver-tests`
job can install the x64 build in a test-signing VM on a self-hosted
runner and run the test suite against it.

**To actually distribute**, all of this still has to be done:

1. Obtain an **EV** code signing certificate. EV is the only type
   Microsoft's Partner Center accepts for kernel-mode submission. The
   key must sit on FIPS 140-2 Level 2 hardware — but a **cloud HSM**
   satisfies that, so no physical token is needed.
2. Submit for [attestation signing](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-attestation)
   via the Hardware Dev Center, and ship the countersigned catalog.
   Since Windows 10 1607 a driver will not load without a Dev Portal
   signature; [cross-signing is no longer accepted](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/cross-certificates-for-kernel-mode-code-signing).
3. Wire the signing step into CI between the build and `stage:driver`.
   A gated placeholder already exists in `release.yml`.

Attestation signing does **not** require the
[Hardware Lab Kit (HLK)](https://learn.microsoft.com/en-us/windows-hardware/test/hlk/) —
Microsoft runs automated checks and countersigns. Full HLK/WHQL testing
is only needed to distribute through Windows Update to retail audiences.

Signing will run **only in CI, with keys delivered over the network** —
never from a signing device attached to a workstation. GhostCOM and
[ThisIsFine](https://github.com/cinderblock/ThisIsFine) are intended to
share one key set and a similar config shape.

See [docs/CODE-SIGNING.md](docs/CODE-SIGNING.md) for the full plan,
including why GhostCOM needs one more stage than a user-mode project.

A UMDF v2 port, which needs only standard Authenticode signing and no
attestation, is an alternative worth evaluating before committing to
the EV path.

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
- **Code signing** — the blocker for publishing anything at all. See
  [Signing](#signing).
- **More bindings** — Python and C# packages, each bundling the same
  driver.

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

## Releasing

**Publishing happens exclusively from CI.** Never from a workstation —
`scripts/guard-publish.ts` is wired in as the npm package's
`prepublishOnly` hook and hard-fails when `CI` is unset, so a stray
`npm publish` dies before it packs. Registry credentials live only in
repo secrets, so a lost or rebuilt machine costs nothing.

Why: CI publishing gives provenance attestation, a reproducible build
from a clean checkout, and an auditable record tied to a specific
commit. A local publish has none of that and can silently ship a dirty
tree or a stale `dist/`.

To release:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

That runs [`release.yml`](.github/workflows/release.yml), which builds
through the same reusable workflow CI uses, then:

| Job | Produces | Gate |
|-----|----------|------|
| `publish` | **Draft** GitHub Release: driver zips per arch, Go CLI, Python wheel + sdist, `SHA256SUMS.txt` | draft — you publish it |
| `publish-npm` | `ghostcom` on npm, with provenance | `release` environment |
| `publish-pypi` | `ghostcom` on PyPI | `release` environment |
| `publish-crates` | `ghostcom` on crates.io | `release` environment |

### No registry tokens exist

All three registries use **OIDC trusted publishing**: the workflow's own
identity is exchanged for credentials that expire almost immediately.
Nothing to store, nothing to rotate, nothing to leak — and a workstation
can be wiped without touching the release path. It also makes publishing
from anywhere else impossible, because the identity being trusted *is*
this workflow.

npm's trusted publishing needs npm >= 11.5.1, newer than the npm bundled
with Node 22, so `publish-npm` upgrades it first. crates.io exchanges the
OIDC token via `rust-lang/crates-io-auth-action`.

### The `release` environment

Already created on the repository, configured with:

- **Required reviewer** (`cinderblock`) — every registry job pauses for
  an approval click. Publishing cannot be undone: npm unpublish is
  limited to 72 hours, and crates.io has no unpublish at all, only yank.
- **Deployment branch policy: tags matching `v*` only** — the release
  environment is unreachable from a branch, so a push to `master` can
  never publish even if a workflow were changed to try.

Go needs no publish job — the module proxy serves whatever the tag
points at. **Its tag must be `go/vX.Y.Z`**, not `vX.Y.Z`, because the
module lives in a subdirectory.

### One-time registry setup

No secrets. Each registry needs a *trusted publisher* configured on its
side, pointing at this repository, `.github/workflows/release.yml`, and
the `release` environment:

| Registry | Where to configure |
|----------|--------------------|
| npm | Package settings → Trusted publisher |
| PyPI | Publishing → Add a trusted publisher (GitHub) |
| crates.io | Crate settings → Trusted publishing |

The only repository secret involved in releasing is `SIGNING_API_TOKEN`,
for driver code signing — not yet configured, see [Signing](#signing).

> Registry **names** are not yet secured. `ghostcom` may already be
> taken on any of the three; check before tagging.
