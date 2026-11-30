# @humanthread/plugin-sdk

Build and package HumanThread extension nodes without changing the HumanThread
repository. The workflow is offline: it does not contact the marketplace,
GitHub, or a HumanThread service.

```bash
pnpm add -D @humanthread/plugin-sdk
pnpm ht-plugin init ./video-tools \
  --package-id io.humanthread.video \
  --display-name "Video tools" \
  --node-type video.trim@1
pnpm ht-plugin validate ./video-tools
pnpm ht-plugin pack ./video-tools --output video-tools.htplugin
pnpm ht-plugin inspect video-tools.htplugin
```

Every command supports `--json`. Failures return exit code `1` and a stable
error code such as `invalid_manifest`, `digest_mismatch`, or
`missing_package_file`.

## Package contract

- `humanthread-plugin.json` is strict v1 JSON. Unknown fields, undeclared
  permissions, unsafe paths, duplicate node types, and incompatible runtime
  targets fail closed.
- `.htplugin` archives use a deterministic file order, fixed ZIP timestamps,
  SHA-256 content digest normalization, and archive metadata. Two packages
  built from the same files are byte-identical.
- `inspect` verifies the archive digest, checksum inventory, manifest digest,
  referenced files, and schema file digests before returning manifest metadata.
- Plugin packages do not contain credentials and cannot read platform tokens,
  complete project environments, or databases.

This package implements the M1 developer workflow only. Installation, signature
trust, isolated execution, and marketplace operations belong to later tasks.
