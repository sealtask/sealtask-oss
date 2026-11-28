# Temporary cargo-audit applicability exceptions

Reviewed 2026-11-28 against RustSec advisory database commit
`3eebb903ba6c43f60c57dc0e15fa61eef06231d1`. The remaining OPAQUE and DOCX
exceptions expire on 2026-12-28. Their dependency upgrades are tracked in
`worklist-oule` and `worklist-3io4`.

The affected versions remain in the lockfiles. The exceptions cover operations
unused by this application. All audit jobs run `cargo audit --deny unsound
--deny yanked`. Vulnerabilities outside the reviewed exceptions and any unsound
or yanked crate fail the build. Unmaintained crates (currently `chrono` and
`chrono-tz`) produce warnings.

Each job first runs `scripts/check-cargo-audit-exceptions.py` to verify the
expiry, exact ignore list, registry checksums, incoming dependency paths,
OPAQUE cipher suite declarations, and reviewed DOCX reader. Tests exercise
drift and expiry. A scope change requires a new applicability review. An
upstream fix allows the exception to be removed.

## crypto-bigint 0.5.5

[RUSTSEC-2026-0387](https://rustsec.org/advisories/RUSTSEC-2026-0387.html)
concerns variable-time secret arithmetic. The sole remaining route is
`opaque-ke 4.0.1` / `voprf 0.5.0` → `elliptic-curve 0.13.8` →
`crypto-bigint 0.5.5`. Cargo also records OPAQUE's optional `ecdsa 0.16.9`
dependency. Every application OPAQUE suite (server, CLI, and iOS) selects
Ristretto255 for both OPRF and TripleDH. Its group arithmetic uses
`curve25519-dalek`; the shared elliptic-curve utilities do not select the
affected big-integer arithmetic. The guard pins these suite declarations and
rejects additional consumers of the old elliptic-curve, ECDSA, or bigint crates.

As of November 28, the latest stable `opaque-ke` and `voprf` releases still
require the 0.13 elliptic-curve family. The three pinned cipher suites and the
Ristretto255 implementations in both crates still use Dalek for group arithmetic.

The active Web Push P-256 implementation now uses `p256 0.14` and patched
`crypto-bigint 0.7`. RFC 8291 payload encryption uses Mozilla's `ece` OpenSSL
backend. A regression test decrypts the message and independently verifies the
VAPID signature using OpenSSL. The R2 client no longer enables unused AWS
SigV4a; an offline presigning test checks its existing HMAC SigV4 behavior.

## Transitive ZIP readers

`undocx 0.5.2` uses `zip 2.6.1` directly and `zip 4.6.1` through
`rs-docx 0.2.0`. These releases are affected by filesystem extraction findings
[RUSTSEC-2026-0367](https://rustsec.org/advisories/RUSTSEC-2026-0367.html),
[RUSTSEC-2026-0368](https://rustsec.org/advisories/RUSTSEC-2026-0368.html),
[RUSTSEC-2026-0369](https://rustsec.org/advisories/RUSTSEC-2026-0369.html), and
[RUSTSEC-2026-0429](https://rustsec.org/advisories/RUSTSEC-2026-0429.html).

The only application call uses `undocx::builder().skip_images().convert_bytes`
after bounded archive validation. The reviewed upstream conversion reads XML
entries in memory and does not call archive extraction. Disabling image export
avoids the converter's filesystem output path. Our direct ZIP dependency is
upgraded to 9.1.0; validation rejects absolute paths, traversal, symlinks,
excessive entry counts, oversized entries, and oversized aggregate content.
Regression coverage checks malicious paths and symlinks are rejected before
conversion and leave no output in a temporary canary directory.

The November 2 review covers RUSTSEC-2026-0429 specifically: the affected
`ZipArchive::extract` allocates a symlink-target buffer from an untrusted declared
size. `undocx`'s `converter/mod.rs` passes a byte cursor to `DocxFile::from_reader`;
`rs-docx`'s `docx.rs` reads named XML entries with `by_name` and `read_to_string`.
Neither conversion path calls `ZipArchive::extract`. Our validator also rejects
symlinks and bounds declared and actual entry sizes before conversion. The
existing checksum, call-site, source-hash, and expiry guards apply unchanged to
this additional extraction-only advisory. There is no patched release of
`undocx` or `rs-docx` available at the review date; their replacement remains
tracked in `worklist-3io4`.

The November 17 review covers two reader findings, fixed in `zip` 9.0.0 and
9.0.5, that the pinned upstream releases cannot adopt:

- [RUSTSEC-2026-0548](https://rustsec.org/advisories/RUSTSEC-2026-0548.html):
  the streaming reader (`read_zipfile_from_stream` / `ZipStreamReader`) can
  report an entry under a local-header name that differs from the central
  directory. Neither `undocx` nor `rs-docx` calls the streaming reader; both
  open a `ZipArchive`, which resolves names from the central directory.
  (`rs-docx`'s optional `async` reader uses `async_zip`, and that feature is
  not enabled.)
- [RUSTSEC-2026-0545](https://rustsec.org/advisories/RUSTSEC-2026-0545.html):
  AES-encrypted entries can be returned without their authentication code
  being checked. `zip 2.6.1` has `aes-crypto` enabled through `undocx`'s
  default features, but both crates read entries only with `by_name`, which
  refuses an encrypted entry with `PASSWORD_REQUIRED` before decrypting; no
  `*_decrypt` API is called. `zip 4.6.1` is built without AES support.

On November 28 the latest published converter releases still required the same
two legacy ZIP versions. The application still validates the archive before
conversion and disables image export. The pinned readers use central-directory
lookups without a password. The guard requires 9.0.5 or later for every other ZIP
version, covering both November reader findings.

The separate zstd findings are fixed by upgrading the OSS lockfile to `zstd
0.13.4`, `zstd-safe 7.4.0`, and `zstd-sys 2.1.2`. They have no audit exception.

The guard pins the upstream reader checksums, permits their legacy ZIP versions
only through these dependency routes, and pins the application reader file's
SHA-256. Changing the reader or introducing another `undocx` call site fails the
guard. This is a drift check supporting the source review, not a formal proof
of reachability. The root and iOS workspaces have no ZIP exception.

## Resolved advisories

SQLx 0.9.1 permits `libsqlite3-sys 0.40.0` in the root lockfile. This release
contains the SQLite fix, so the SQLite exception was removed on November 28.
[RUSTSEC-2026-0459](https://rustsec.org/advisories/RUSTSEC-2026-0459.html)

Both workspaces that depend on `url` now lock 2.5.9, which fixes the nested-URL
stack overflow. [RUSTSEC-2026-0592](https://rustsec.org/advisories/RUSTSEC-2026-0592.html)
