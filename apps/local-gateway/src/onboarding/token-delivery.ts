import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

function tokenError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** 一次性 token 只经标准输入投递，落 0600 临时文件供只读挂载，绝不进入命令行参数或环境变量。 */
export async function writeTokenFileFromStdin(input: {
  stdin: string;
  directory: string;
  fileName: string;
}): Promise<string> {
  const token = input.stdin.trim();
  if (!token) throw tokenError("binding_token_empty", "Binding token is empty");
  if (!/^[A-Za-z0-9._~+/=-]{16,4096}$/u.test(token)) {
    throw tokenError("binding_token_invalid", "Binding token is invalid");
  }
  const path = join(input.directory, input.fileName);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${token}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

export async function removeTokenFile(path: string): Promise<void> {
  await rm(path, { force: true });
}

const TOKEN_ARGUMENT_PATTERN = /^--(?:binding-)?token(?:=|$)/u;

export function assertNoTokenInArgumentList(args: readonly string[]): void {
  for (const arg of args) {
    if (TOKEN_ARGUMENT_PATTERN.test(arg)) {
      throw tokenError("binding_token_in_arguments", "Binding token must be delivered through stdin");
    }
  }
}
