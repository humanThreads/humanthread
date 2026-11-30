import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("database tests build the orchestration core they import", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../packages/db/package.json", import.meta.url), "utf8"));

  assert.equal(
    packageJson.scripts.pretest,
    "pnpm --filter @humanthread/orchestration-core build && DATABASE_URL=mysql://placeholder:placeholder@localhost:3306/placeholder pnpm --dir ../.. db:generate",
  );
  assert.equal(
    packageJson.scripts.prebuild,
    "pnpm --filter @humanthread/shared --filter @humanthread/workflow-core --filter @humanthread/plugin-sdk --filter @humanthread/orchestration-core --workspace-concurrency=1 --sort build && DATABASE_URL=mysql://placeholder:placeholder@localhost:3306/placeholder pnpm --dir ../.. db:generate",
  );
});

test("orchestration worker typecheck builds the database declarations it imports", async () => {
  const packageJson = JSON.parse(await readFile(
    new URL("../apps/orchestration-worker/package.json", import.meta.url),
    "utf8",
  ));

  assert.equal(packageJson.scripts.pretypecheck, "pnpm --filter @humanthread/db build");
  assert.equal(packageJson.scripts.pretest, "pnpm --filter @humanthread/db build");
});

test("local Agent build generates the Prisma client before compiling its scripts", async () => {
  const packageJson = JSON.parse(await readFile(
    new URL("../apps/local-agent/package.json", import.meta.url),
    "utf8",
  ));

  assert.equal(
    packageJson.scripts.prebuild,
    "pnpm --filter @humanthread/live-session-journal build && pnpm --filter @humanthread/project-loop-sync build && pnpm --filter @humanthread/db build",
  );
});

test("video trim example builds its ignored runtime entry before testing", async () => {
  const packageJson = JSON.parse(await readFile(
    new URL("../examples/plugins/video-trim/package.json", import.meta.url),
    "utf8",
  ));

  assert.equal(packageJson.scripts.build, "node scripts/build.mjs");
  assert.equal(packageJson.scripts.pretest, "pnpm build");
});

test("video trim example build copies only the committed runtime source", async () => {
  const root = await mkdtemp(join(tmpdir(), "humanthread-video-trim-build-"));
  try {
    const source = "export async function execute() { return \"ok\"; }\n";
    await writeFile(join(root, "source.js"), source);
    const buildModuleUrl = new URL("../examples/plugins/video-trim/scripts/build.mjs", import.meta.url);
    const { buildVideoTrimPlugin } = await import(buildModuleUrl);

    await buildVideoTrimPlugin({ root, source: "source.js", output: "dist/index.js" });

    assert.equal(await readFile(join(root, "dist", "index.js"), "utf8"), source);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("script tests build the orchestration core they import", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

  assert.equal(
    packageJson.scripts["pretest:scripts"],
    "pnpm --filter @humanthread/shared --filter @humanthread/orchestration-core --workspace-concurrency=1 --sort build",
  );
});

test("root tests wait for the shared ESM build before parallel workspace tests", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

  assert.equal(
    packageJson.scripts.test,
    "pnpm test:scripts && pnpm -r --workspace-concurrency=1 test",
  );
});

test("database type checks rebuild their workspace declarations first", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../packages/db/package.json", import.meta.url), "utf8"));

  assert.equal(
    packageJson.scripts.pretypecheck,
    "pnpm --filter @humanthread/shared --filter @humanthread/workflow-core --filter @humanthread/plugin-sdk --filter @humanthread/orchestration-core --workspace-concurrency=1 --sort build",
  );
});

test("knowledge indexer checks build workspace declarations in dependency order", async () => {
  const implementationPackageJson = JSON.parse(await readFile(
    new URL("../packages/knowledge-indexer/package.json", import.meta.url),
    "utf8",
  ));
  const databasePackageJson = JSON.parse(await readFile(
    new URL("../packages/db/package.json", import.meta.url),
    "utf8",
  ));
  const packageJson = JSON.parse(await readFile(
    new URL("../apps/knowledge-indexer/package.json", import.meta.url),
    "utf8",
  ));

  const implementationBuild = "pnpm --filter @humanthread/shared build";
  const serviceBuild = "pnpm --filter @humanthread/db build && pnpm --filter @humanthread/knowledge-indexer build";
  assert.equal(implementationPackageJson.scripts.prebuild, implementationBuild);
  assert.equal(implementationPackageJson.scripts.pretest, implementationBuild);
  assert.equal(implementationPackageJson.scripts.pretypecheck, implementationBuild);
  assert.equal(databasePackageJson.scripts.prebuild, "pnpm --filter @humanthread/shared --filter @humanthread/workflow-core --filter @humanthread/plugin-sdk --filter @humanthread/orchestration-core --workspace-concurrency=1 --sort build && DATABASE_URL=mysql://placeholder:placeholder@localhost:3306/placeholder pnpm --dir ../.. db:generate");
  assert.equal(packageJson.scripts.pretypecheck, serviceBuild);
  assert.equal(packageJson.scripts.pretest, serviceBuild);
});

test("workflow core typechecks rebuild the shared declarations it imports", async () => {
  const packageJson = JSON.parse(await readFile(
    new URL("../packages/workflow-core/package.json", import.meta.url),
    "utf8",
  ));

  assert.equal(packageJson.scripts.pretypecheck, "pnpm --filter @humanthread/shared build");
});

test("plugin SDK tests run source tests instead of stale generated copies", async () => {
  const packageJson = JSON.parse(await readFile(new URL("../packages/plugin-sdk/package.json", import.meta.url), "utf8"));

  assert.equal(packageJson.scripts.test, "vitest run src");
  assert.equal(packageJson.scripts.pretest, "pnpm build");
});

test("container builds compile the plugin SDK before the database declarations", async () => {
  const dockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
  const pluginSdkBuild = dockerfile.indexOf("RUN pnpm --filter @humanthread/plugin-sdk build");
  const databaseBuild = dockerfile.indexOf("RUN pnpm --filter @humanthread/db build");

  assert.notEqual(pluginSdkBuild, -1, "Dockerfile must build @humanthread/plugin-sdk");
  assert.notEqual(databaseBuild, -1, "Dockerfile must build @humanthread/db");
  assert.ok(pluginSdkBuild < databaseBuild, "@humanthread/plugin-sdk must be built before @humanthread/db");
});

test("standard Worker builds compile its package declaration dependencies first", async () => {
  const dockerfile = await readFile(new URL("../docker/worker/Dockerfile", import.meta.url), "utf8");
  const declarationBuild = dockerfile.indexOf(
    "pnpm --filter @humanthread/shared --filter @humanthread/plugin-sdk --filter @humanthread/orchestration-core --workspace-concurrency=1 --sort build",
  );
  const cliBuild = dockerfile.indexOf("pnpm --filter @humanthread/ht-cli build");

  assert.notEqual(declarationBuild, -1, "Worker Dockerfile must build its workspace declarations in dependency order");
  assert.notEqual(cliBuild, -1, "Worker Dockerfile must build @humanthread/ht-cli");
  assert.ok(declarationBuild < cliBuild, "Worker workspace declarations must be built before @humanthread/ht-cli");
});
