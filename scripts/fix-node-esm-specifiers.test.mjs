import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL("./fix-node-esm-specifiers.mjs", import.meta.url));

test("adds .js extensions to static and dynamic relative imports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "humanthread-esm-specifiers-"));
  try {
    const file = join(directory, "sample.js");
    for (const name of ["static.js", "side-effect.js", "dynamic.js"]) {
      await writeFile(join(directory, name), "", "utf8");
    }
    await writeFile(join(directory, "..", "exported.js"), "", "utf8");
    await writeFile(file, [
      'import { value } from "./static";',
      'import "./side-effect";',
      'export * from "../exported";',
      'const dynamic = await import("./dynamic");',
      "",
    ].join("\n"));

    await execFileAsync(process.execPath, [scriptPath, directory]);

    await expectSource(file, [
      'import { value } from "./static.js";',
      'import "./side-effect.js";',
      'export * from "../exported.js";',
      'const dynamic = await import("./dynamic.js");',
      "",
    ].join("\n"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("leaves directory index imports for Node's package resolution instead of producing a missing file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "humanthread-esm-directory-"));
  try {
    const file = join(directory, "sample.js");
    await writeFile(file, 'import { value } from "./providers";\n', "utf8");

    await execFileAsync(process.execPath, [scriptPath, directory]);

    await expectSource(file, 'import { value } from "./providers";\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("falls back to index.js only for an actual module directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "humanthread-esm-index-"));
  try {
    const file = join(directory, "sample.js");
    await writeFile(file, 'import { value } from "./providers";\n', "utf8");
    await execFileAsync(process.execPath, ["-e", `require('node:fs').mkdirSync(${JSON.stringify(join(directory, "providers"))})`]);
    await writeFile(join(directory, "providers", "index.js"), "export const value = 1;\n", "utf8");

    await execFileAsync(process.execPath, [scriptPath, directory]);

    await expectSource(file, 'import { value } from "./providers/index.js";\n');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function expectSource(file, expected) {
  assert.equal(await readFile(file, "utf8"), expected);
}
