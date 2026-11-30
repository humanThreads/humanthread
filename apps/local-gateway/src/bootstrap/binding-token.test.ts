import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { consumeBindingTokenFile, readBindingTokenFile } from "./binding-token";

const paths: string[] = [];

afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(content: string): Promise<{ path: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "humanthread-gateway-binding-"));
  paths.push(root);
  const path = join(root, "input-token");
  const dataDir = join(root, "data");
  await writeFile(path, content, { mode: 0o600 });
  return { path, dataDir };
}

describe("gateway binding token file", () => {
  it("copies a valid one-time token into private gateway data", async () => {
    const { path, dataDir } = await fixture(`htgw_${"a".repeat(43)}\n`);
    const token = `htgw_${"a".repeat(43)}`;

    await expect(consumeBindingTokenFile({ source: path, dataDir })).resolves.toBe(token);
    await expect(readFile(join(dataDir, "binding-token"), "utf8")).resolves.toBe(token);
    await expect(readFile(path, "utf8")).resolves.toBe(`${token}\n`);
  });

  it("rejects an invalid token without copying it", async () => {
    const { path, dataDir } = await fixture("not-a-binding-token");

    await expect(consumeBindingTokenFile({ source: path, dataDir })).rejects.toThrow(/invalid/u);
    await expect(readFile(join(dataDir, "binding-token"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reads only the private working copy after registration", async () => {
    const { path, dataDir } = await fixture(`htgw_${"b".repeat(43)}`);

    await expect(readBindingTokenFile(path)).resolves.toBe(`htgw_${"b".repeat(43)}`);
    await expect(consumeBindingTokenFile({ source: path, dataDir })).resolves.toBe(`htgw_${"b".repeat(43)}`);
    await expect(readBindingTokenFile(join(dataDir, "binding-token"))).resolves.toBe(`htgw_${"b".repeat(43)}`);
  });
});
