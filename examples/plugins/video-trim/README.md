# Video trim example

This credential-free plugin demonstrates the M1 extension contract. It accepts
an asset identifier and a duration, then returns a deterministic trim interval.
It does not read media, call a model, access the network, or persist data.

```bash
pnpm --filter @humanthread/example-video-trim-plugin build
pnpm --filter @humanthread/example-video-trim-plugin test
pnpm --filter @humanthread/example-video-trim-plugin validate
pnpm --filter @humanthread/example-video-trim-plugin plugin:pack
pnpm --filter @humanthread/plugin-sdk exec ht-plugin inspect ../../../artifacts/video-trim.htplugin
```

`src/index.js` is the committed implementation source. `build` copies it to
the ignored `dist/index.js` runtime entry, and `test` and `plugin:pack` run
that build first. Edit `src/index.js`, not generated output.
