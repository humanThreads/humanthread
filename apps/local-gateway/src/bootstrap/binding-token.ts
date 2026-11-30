import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const BINDING_TOKEN_PATTERN = /^htgw_[A-Za-z0-9_-]{43}$/u;

export async function consumeBindingTokenFile(input: {
  source: string;
  dataDir: string;
}): Promise<string> {
  const token = await readBindingTokenFile(input.source);
  const target = join(input.dataDir, "binding-token");
  await mkdir(input.dataDir, { recursive: true, mode: 0o700 });
  await writeFile(target, token, { mode: 0o600 });
  await chmod(target, 0o600);
  return token;
}

export async function readBindingTokenFile(path: string): Promise<string> {
  const token = (await readFile(path, "utf8")).trim();
  if (!BINDING_TOKEN_PATTERN.test(token)) {
    throw new Error("Gateway binding token file is invalid");
  }
  return token;
}
