import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("standard Worker image uses a numeric non-root user for Kubernetes runAsNonRoot", async () => {
  const dockerfile = await readFile(new URL("../docker/worker/Dockerfile", import.meta.url), "utf8");
  const userLines = dockerfile.split("\n").filter((line) => /^USER\s+/u.test(line.trim()));
  assert.deepEqual(userLines.map((line) => line.trim()), ["USER 10001:10001"]);
  assert.match(dockerfile, /useradd --system --uid 10001 --gid humanthread/u);
});
