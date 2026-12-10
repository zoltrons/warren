# Updates from GitHub releases

Every `v*` tag builds a signed `.crx`, a `.zip`, a CycloneDX SBOM (`.sbom.json`) and an **`updates.xml`** (`.github/workflows/release.yml`).
The tag must be annotated: its message, the version's `CHANGELOG.md` section, becomes the release notes, titled `Warren X.Y.Z`
(`git tag -s vX.Y.Z --cleanup=verbatim -F notes.md`; without `verbatim` git drops the `###` headings). It must also
be **signed** with a key listed in `.github/allowed_signers` (SSH, principal `warren-release`): the `tag-signed` job
refuses any other tag before anything is built, so write access to the repository alone cannot ship a release. The
tagged commit must also be on `main` with a green full run of the `ci` workflow on it, dispatched or nightly (the
`ci-passed` job, which runs first: the signer list is only read from a commit it accepted). A push's own run does not
count: it runs only the jobs its change needs, while a full run's fan-in fails on a skipped job. `bash tools/release.sh
X.Y.Z` does all of this in order: it starts a full `ci` run (or reuses one that passed) and waits for it, signs the tag with the CHANGELOG section, checks it with `tools/verify-tag.sh` and pushes it. To add or replace a signing key, change
`.github/allowed_signers` on `main` first.
The build job also runs `node tools/totp-sites.mjs` first, so every release carries the current list of sites that offer
authenticator-app codes (read from 2fa.directory's public API; the extension itself never contacts it). The tool
keeps only well-formed domain names and fails the build when the answer is missing or has a different shape.
The manifest's `update_url` points at `https://github.com/zoltrons/warren/releases/latest/download/updates.xml`,
which always resolves to the newest release's update manifest:

```xml
<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">
  <app appid="<extension id>">
    <updatecheck codebase=".../releases/download/vX.Y.Z/warren-vX.Y.Z.crx" version="X.Y.Z" />
  </app>
</gupdate>
```

The browser polls it on its own schedule (a few hours), downloads the `.crx` when `version` is newer than the
installed one, checks the signature against the extension's key and installs it. Nothing in the extension code
makes the request.

- **The extension id is fixed by the `CRX_KEY` secret.** The workflow derives the id from it (SHA-256 of the
  public key, first 128 bits, written with `a`-`p`), so a new key means a new extension that cannot update the
  old one. Never regenerate it. Warren's id is `nkaabaakdmjjoplnpijkcnpmenphaikf`; the release fails on any other.
- **The signing job runs no third-party code.** `tools/pack-crx.mjs` writes the CRX3 file (the released `.zip`,
  signed) with `node:crypto` only and reads it back before publishing; the job installs no npm package and starts no
  browser, so a compromised dependency never sees `CRX_KEY`. `node tools/pack-crx.mjs --verify <file.crx>` checks a
  download and prints its extension id.
- **Every released file carries signed build provenance.** The release job attests the `.crx`, `.zip`, SBOM and
  `updates.xml` (SLSA provenance via Sigstore, `actions/attest`), so a download can be traced to the commit and
  workflow run that built it: `gh attestation verify warren-vX.Y.Z.crx --repo zoltrons/warren`. A release also
  refuses to build while `npm audit` (high) or `cargo deny check advisories` fails.
- **Only builds that contain `update_url` can update themselves.** An older install has to be replaced by hand
  once.
- **The browser decides whether an off-store extension may update.** Chromium honours `update_url` for extensions
  installed by enterprise policy, which also works for personal machines. On macOS, for example, a managed
  preference for the browser's bundle id with `ExtensionInstallForcelist` set to
  `nkaabaakdmjjoplnpijkcnpmenphaikf;https://github.com/zoltrons/warren/releases/latest/download/updates.xml` installs and keeps
  the extension current. A hand-installed `.crx` is refused by stock Chrome, and Chromium forks differ in what
  they allow, so check yours before relying on it.
