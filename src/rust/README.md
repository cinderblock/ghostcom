# ghostcom

Virtual COM port creation for Windows, backed by the GhostCOM KMDF
kernel driver.

## Status: skeleton

This crate currently publishes only the **protocol surface**:

- [`wire`] — the `#[repr(C)]` request/response payloads
- [`ioctl`] — the `IOCTL_GCOM_*` control codes
- [`error`] — the crate's error type

That is enough to drive the device by hand through `DeviceIoControl`,
but there is no high-level API yet. `Port`, `PortStream`, and signal
watching are being extracted incrementally from the Node binding's
napi-rs addon, which today holds the complete implementation.

**If you want a working GhostCOM integration right now, use the Node.js
package** (`npm install ghostcom`) — see
[`src/node`](../node/) in the repository.

## Driver binaries

> **Not published yet.** This crate is not on crates.io. Publishing is
> blocked on driver code signing, which has not been set up — a driver
> bundled today would be test-signed and would not load without
> `bcdedit /set testsigning on`.

The packaging mechanism exists: `bun run scripts/build.ts stage:driver`
copies driver binaries into `driver/<arch>/` at pack time, and
`Cargo.toml`'s `include` ships them. They are absent from a source
checkout — build them with `bun run build:driver` at the repository
root.

## Protocol

`src/driver/src/ioctls.h` in the monorepo is the canonical definition of
the protocol. The types in this crate mirror it by hand, as does
`src/node/addon/src/wire.rs`. Any change must be applied to all three,
and an incompatible change must bump `wire::GCOM_PROTOCOL_VERSION_MAJOR`.

`wire.rs` and `ioctl.rs` here are deliberately kept textually close to
the addon's copies so that the eventual convergence — where the addon
depends on this crate rather than duplicating it — is a clean diff.

## License

MIT
