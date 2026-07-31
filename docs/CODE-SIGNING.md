# Code Signing — GhostCOM

> **Status: not set up.** There is no production code signing for GhostCOM
> today. No keys have been purchased. Everything below describes the intended
> shape, not something that works right now. Released drivers are **test-signed**
> and load only on a machine with `bcdedit /set testsigning on`.

This document exists so the plan is written down and so this repo and
[ThisIsFine](https://github.com/cinderblock/ThisIsFine) stay aligned — the two
projects are intended to **share one set of signing keys** and use a similar
config shape.

## Principles

1. **Signing happens in CI, never on a workstation.** Keys are delivered over
   the network from a cloud HSM. No signing hardware is plugged into a dev
   machine, ever.
2. **The private key never touches a runner.** The artifact is submitted to the
   signing service; the signed artifact comes back.
3. **Nothing claims to be signed until it is.** See commit `dd2f703` — this repo
   has a history of documentation over-claiming a pipeline that did not exist.

## Why GhostCOM needs one more stage than ThisIsFine

ThisIsFine ships user-mode artifacts (a service `.exe`, an `.msi`). A single
Authenticode signature finishes the job.

GhostCOM ships a **kernel-mode driver**. Authenticode alone will not make it
load. Two stages are required:

| Stage | What | Applies to |
|---|---|---|
| 1 | Authenticode-sign `ghostcom.sys`, `ghostcom.cat`, `ghostcom-port.cat` with an **EV** cert in a cloud HSM | both repos |
| 2 | Submit the signed catalog to **Microsoft Partner Center** for attestation signing; ship the countersigned catalog | GhostCOM only |

Since Windows 10 1607, a kernel-mode driver will not load unless it carries a
signature from the Microsoft Dev Portal. Cross-signing with a CA-issued
certificate is no longer accepted. Stage 1 on its own produces a driver that
still only works under test signing — i.e. exactly what we already have.

### Consequences for buying certificates

- **It must be EV.** Extended Validation is the only certificate type Partner
  Center accepts for kernel-mode driver submission. An OV/standard certificate
  could sign the `.node` addon but could not get the driver through the portal.
- **SignPath Foundation's free OSS tier is not a route here.** It provides
  Authenticode signing for open-source projects, not a driver-capable EV
  certificate.
- **The "no local hardware" requirement is still satisfiable.** EV private keys
  must live on FIPS 140-2 Level 2 hardware, but a **cloud HSM** meets that
  requirement — SignPath (commercial), Azure Trusted Signing, DigiCert
  KeyLocker, and SSL.com eSigner all qualify. No USB token needs to exist.
- Attestation-signed drivers cannot be distributed via Windows Update to retail
  audiences; that needs full WHQL/HLK testing. Attestation is enough for
  ordinary installation.

## What is checked in today

### `.signpath/artifact-configuration.json`

Lists the signable artifacts. Deliberately mirrors ThisIsFine's file of the same
name so the two repos are comparable.

```
driver-sys       -> ghostcom.sys
driver-cat       -> ghostcom.cat
driver-port-cat  -> ghostcom-port.cat
```

The `.node` addon is intentionally absent — it needs no signature to be usable
from Node.js/Bun, which is what `release.yml` already tells users.

> **Caveat, carried over from ThisIsFine:** this JSON is *not* SignPath's real
> schema. SignPath's artifact configuration is XML, authored in their dashboard.
> ThisIsFine's `docs/CODE-SIGNING.md` is explicit that its copy is "a reference".
> This file is the same kind of reference. If SignPath ends up being the chosen
> provider, both repos should move to a real `artifact-configuration.xml`.

### The gated step in `release.yml`

A single step guarded by `if: env.SIGNING_API_TOKEN != ''`, sitting between
artifact download and bundling — so signed bytes are what gets zipped and what
`SHA256SUMS.txt` covers.

With no `SIGNING_API_TOKEN` secret configured (the situation today) the step is
skipped and releases behave exactly as before. If the secret is ever set while
the provider step is still unimplemented, the step **fails loudly** rather than
publishing test-signed binaries that look production-signed.

Note `publish` runs on `ubuntu-latest`. An API-submission provider (SignPath)
works there. A provider that shells out to `signtool.exe` needs a Windows
runner, which means splitting the job or moving signing into `build.yml`.

## Still to decide

1. **Which provider.** Determines the CI shape. SignPath keeps the two repos
   closest, since ThisIsFine already wires up
   `signpath/github-action-submit-signing-request@v1`.
2. **How stage 2 is automated.** Partner Center submission is asynchronous and
   needs a Hardware Dev Center account; it is not a drop-in Action.
3. **Whether both repos move to real SignPath XML** instead of the placeholder
   JSON.

## Related

- `README.md` — "Signing" section, current test-signing reality
- `ATTEMPTS.md` — test-signing setup, and the Bun-spawn `Cert:` drive bug
- `scripts/build-driver.ps1` — local/CI **test** signing, which is not and will
  never become the production path
