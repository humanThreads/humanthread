# HumanThread Release Packaging And Upload

All release machines use the same uploader. The machine builds only the artifact
supported by its local toolchain, then passes that file to the wrapper for its
operating system. A successful build is not a published release until upload,
HEAD verification, and the conditional `latest.json` update all succeed.

## Requirements

- Node.js 22 or newer and this repository checkout.
- The package dependencies installed with `pnpm install --frozen-lockfile`.
- macOS Desktop builds use electron-builder (no Rust toolchain required).
- Android builds additionally require JDK 21 and an Android SDK
  (`ANDROID_HOME`/`ANDROID_SDK_ROOT`), or the SDK bootstrap script when the
  builder has curl/unzip and can reach `dl.google.com`.
- Five non-empty environment variables: `HUMANTHREAD_OSS_ENDPOINT`,
  `HUMANTHREAD_OSS_REGION`, `HUMANTHREAD_OSS_BUCKET`,
  `HUMANTHREAD_OSS_ACCESS_KEY_ID`, and
  `HUMANTHREAD_OSS_ACCESS_KEY_SECRET`.
- Release credentials scoped to `downloads/desktop/*`, `downloads/mobile/*`,
  `downloads/cli/*`, and `downloads/releases/latest.json`. Do not grant delete
  or Bucket administration permissions.

Never place credentials in arguments, checked-in files, shell history examples,
or CI logs.

## Desktop Source Branch Gate

Every Desktop package and Desktop publication must be executed from a clean
local `main` checkout whose `HEAD` exactly matches `origin/main`. This applies
to macOS, Windows, and Linux Desktop artifacts, both the package command and
the `scripts/releases/upload-release*` publisher. Feature branches, detached
HEADs, temporary worktrees, uncommitted changes, and local-only commits are
verification-only inputs and must never produce a published Desktop artifact.

The publisher fails closed before reading OSS credentials when this condition
is not met. This gate is separate from the Web Jenkins pipeline; Jenkins
already enforces its own production `main` branch gate.

## Upload Commands

Use `--publish` only after the local package has passed its platform smoke test.
Without it, the uploader creates and verifies an immutable candidate object but
does not change the stable catalog.

### macOS Apple Silicon on a Mac builder

```sh
version="<semver>"
pnpm --filter @humanthread/local-agent package:macos-download -- \
  --output-directory "<release-output-directory>"
scripts/releases/upload-release.sh \
  --file "<release-output-directory>/humanthread-local-agent-macos-arm64.zip" \
  --product desktop --platform macos --arch arm64 --version "$version" --publish
```

Before upload, verify ZIP integrity and run `codesign --verify --deep --strict`
against the extracted `.app`. Do not publish a DMG whose image or embedded App
signature fails verification, and never rename a ZIP to `.dmg`. The
`package:macos-download` script verifies the staged App and records whether a
valid signature exists; electron-builder signs with the configured Developer ID
when one is available, otherwise the package stays an unsigned internal preview.
`package:macos-dmg` builds a versioned DMG with electron-builder.

### macOS Intel on an Intel-capable macOS builder

```sh
pnpm --filter @humanthread/local-agent package:macos-download -- --output-directory <release-output-directory>
scripts/releases/upload-release.sh \
  --file <path-to-HumanThread.zip> \
  --product desktop --platform macos --arch x64 --version <semver> --publish
```

### Windows x64 on the dedicated Windows machine

```bat
pnpm --filter @humanthread/local-agent electron:build -- --win msi
scripts\releases\upload-release.bat ^
  --file "apps\local-agent\dist-installers\HumanThread-<semver>-windows-x64.msi" ^
  --product desktop --platform windows --arch x64 --version <semver> --publish
```

### Linux x64 on a Linux x64 builder

The Electron migration covers macOS and Windows only. Linux Desktop packaging
rules remain in the release matrix but are not produced by this change; they
require a separate electron-builder Linux target decision.

### Android on the configured Android builder

The Capacitor Android client lives in `apps/mobile-android`. Build a signed
universal APK (see `docs/architecture/mobile-android-client.md`), smoke test it,
then publish:

```sh
pnpm --filter @humanthread/mobile-android build:apk   # requires signing env vars
scripts/releases/upload-release.sh \
  --file apps/mobile-android/dist-android/HumanThread-<semver>-android.apk \
  --product mobile --platform android --arch universal --version <semver> --publish
```

Jenkins can perform both steps when `PUBLISH_ANDROID_APK=true` and the Android
signing plus OSS credentials are configured. When signing material or the
Android toolchain is missing, the pipeline fails with an explicit
`android_signing_unconfigured` / `android_toolchain_unconfigured` error and
publishes nothing.

### Agent CLI on Node.js 22

```sh
pnpm --filter @humanthread/ht-cli package:release
scripts/releases/upload-release.sh \
  --file packages/cli-wrapper/release/humanthread-ht-cli-<semver>.tgz \
  --product cli --platform node --arch any --version <semver> --publish
```

## Failure Rules

- An existing immutable version object is a conflict and is never overwritten.
- A size or SHA256 mismatch leaves the stable catalog unchanged.
- An ETag conflict leaves the verified candidate object unpublished. Re-read
  the catalog before deciding whether to retry.
- One platform failure must not alter any other artifact entry.
- Missing tools, credentials, signing material, or platform machines keep that
  artifact unpublished. They are not evidence of a successful release.
