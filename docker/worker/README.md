# HumanThread Linux Worker Images

Build and publish Worker images only from the synchronized primary `main` checkout. Standard, HumanThread development, and `disaster` images use internal Harbor (`internal.example.com`) only.

Runtime secrets are injected by Docker `--env-file` or Kubernetes Secrets:
`HT_WORKER_POOL_TOKEN`, optional `HT_GIT_USERNAME` + `HT_GIT_TOKEN`, and
`GIT_AUTHOR_NAME` + `GIT_AUTHOR_EMAIL` for commits, plus `UNITY_LICENSE` for
disaster. Do not bake these values into image layers. Git credential and author
pairs must be complete when set.

The standard image starts `ht worker run` through the entrypoint. `HT_PLATFORM_URL`,
`HT_WORKER_POOL_TOKEN`, and `HT_WORKER_POOL_NAME` are mandatory. The pool name must
exactly match the display name of the Pool that issued the token; this makes a
derived image such as `disaster` visible and prevents a token from being silently
used with the wrong deployment label. The name is not a Worker session identity:
replicas use `HT_WORKER_INSTANCE_ID` or their container hostname. Model endpoint,
API key, model, and reasoning effort are supplied only in the immutable claimed assignment.

For project-specific derived images, see [`docs/guides/project-worker-image-build.md`](../../docs/guides/project-worker-image-build.md) and copy [`project.Dockerfile.example`](./project.Dockerfile.example). The repository also provides [`humanthread-dev.Dockerfile`](./humanthread-dev.Dockerfile), which adds pnpm 10.33.2 and native build tools required by the HumanThread monorepo. The guide covers Harbor-only publishing, runtime Secret injection, and Kubernetes deployment boundaries.
