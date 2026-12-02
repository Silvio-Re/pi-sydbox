# Support matrix

What this repository claims to support, and the committed evidence behind each
row. Claims are limited to what is tested or recorded in the repository: a row
without evidence here is a bug, not an aspiration. Pending rows are marked and
name the roadmap item that fills them.

| Host | Component | Claimed version / path | Status | Evidence |
| --- | --- | --- | --- | --- |
| Linux < 7.2, x86_64 | syd engine, distro path (default, P6) | 3.59.0 third-party binary (Arch `syd-3.59.0-1-x86_64`), sha256 `700585cd…`, behind the local libseccomp 2.6.0 launcher wrapper | bytes verified, install verified; executed green 2026-11-30 (corpus 15/15 + gate PASS, label p3-gate-distro; docs/evidence/gate-session-20261130/) | [docs/environment.md](environment.md) (Engine acquisition), [syd.lock](../syd.lock) (`distroBuild`: url, package + binary sha256, packager, provenance notes), install script `tools/setup/install-distro.sh` (fails closed on either hash). Recorded feature difference from the maintainer build: `+oci`, no `+systemd`. Agent surfaces cannot host engine runs (`docs/environment.md`, Limits); the real drill runs on the maintainer's 6.8 machine |
| Linux < 7.2 | syd engine, source path (`--build-from-source`, or non-x86_64) | 3.59.0 built from the `v3.59.0` tag, maintainer build sha256 `db994415…` | tested (author's machine) | [docs/environment.md](environment.md) (Engine acquisition: 3.60.0 needs landlock ABI 10, Linux 7.2), [syd.lock](../syd.lock) (`sourceBuild`: tag, commit `7e602aa`, toolchain, sha256), build script `tools/setup/build-engine.sh`, [docs/evidence/p3-gate-20261126/](evidence/p3-gate-20261126/README.md) (the same build verified on a second machine) |
| Linux >= 7.2 | syd engine | 3.60.0 signed release tarball | artifact signature-verified; execution pending a 7.2 machine | [docs/environment.md](environment.md) (release path), [syd.lock](../syd.lock) (`url`, `sha512`, minisign `signingKey`), verification chain `tools/verify-artifact.sh` + `tools/syd-release.pub`. No machine in the >= 7.2 band has run the corpus yet; the P3/M6 sessions executed on the 6.8 band, so that run remains open until a >= 7.2 machine is arranged ([docs/ROADMAP.md](ROADMAP.md)) |
| any host | pi (`@earendil-works/pi-coding-agent`) | 1.6.0 (exact devDependency pin) | tested | [package.json](../package.json) (devDependencies), API surface asserted by `test/pi-contract.test.ts` (exported `createLocalBashOperations`, dialog `timeout` option, `tool_call`/`tool_result`/`user_bash` events), dialog behavior measured headless in [docs/evidence/p0-auto-deny-20261125/](evidence/p0-auto-deny-20261125/) |
| any host | pi-web (`@agegr/pi-web`) | 0.18.0 | install recorded, browser layer pending | [syd.lock](../syd.lock) (`hosts.piWeb`: the maintainer's daily-driver install is 0.18.0), resolved by `tools/weekly-check.sh`. The browser-layer auto-deny confirmation rides the M5 soak (roadmap M3, folded) |
| Ubuntu-class guest, kernel 6.8 | operating system | the author's machine only | tested | [docs/environment.md](environment.md) (prerequisites, measured 6.8 guest with landlock ABI 4, per [syd.lock](../syd.lock) notes). Nothing broader is claimed: no other distribution, kernel or machine has been tested. The second kernel band (>= 7.2) is pending; the P3 gate folded into the executed M6 session on the 6.8 band, so the >= 7.2 run remains open until a machine in that band exists |
| Debian 13, kernel 6.18 (source band) | second machine, engine build only | `make setup`'s source path verified end to end on a fresh clone: band detection, libseccomp 2.6.0, engine 3.59.0 at the pinned tag/commit, machine-lock provisioning | build verified, exec blocked | [docs/evidence/p3-gate-20261126/](evidence/p3-gate-20261126/README.md) — the engine executes `--check` but every sandboxed exec exits ENOSYS inside that VM's agent harness (`docs/environment.md`, Limits), so the runtime claims stay on the author's machine only |

Maintenance: dependency drift (syd on crates.io / GitLab tags / distfiles, both
npm packages, and the repo devDependencies) is reported by
`tools/weekly-check.sh`; the comparison baselines are [syd.lock](../syd.lock)
and [package.json](../package.json). The engine-per-band acquisition policy is
[docs/environment.md](environment.md), "Engine acquisition".
