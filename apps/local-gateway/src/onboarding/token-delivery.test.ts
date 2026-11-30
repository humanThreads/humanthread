import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertNoTokenInArgumentList, removeTokenFile, writeTokenFileFromStdin } from "./token-delivery";

describe("one-time binding token delivery", () => {
  it("writes the token from stdin into a 0600 file and keeps it out of arguments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "humanthread-token-"));
    try {
      const path = await writeTokenFileFromStdin({
        stdin: "fixture-one-time-token\n",
        directory: dir,
        fileName: "binding-token",
      });
      expect(path).toBe(join(dir, "binding-token"));
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await readFile(path, "utf8")).trim()).toBe("fixture-one-time-token");
      expect(() => assertNoTokenInArgumentList(["--platform-url", "https://platform.internal"]))
        .not.toThrow();
      expect(() => assertNoTokenInArgumentList(["--binding-token", "secret"]))
        .toThrowError(expect.objectContaining({ code: "binding_token_in_arguments" }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects an empty token and removes the temporary file after registration", async () => {
    const dir = await mkdtemp(join(tmpdir(), "humanthread-token-"));
    try {
      await expect(writeTokenFileFromStdin({ stdin: "  \n", directory: dir, fileName: "token" }))
        .rejects.toMatchObject({ code: "binding_token_empty" });
      const path = await writeTokenFileFromStdin({
        stdin: "fixture-token-0123456789",
        directory: dir,
        fileName: "token",
      });
      await removeTokenFile(path);
      await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
