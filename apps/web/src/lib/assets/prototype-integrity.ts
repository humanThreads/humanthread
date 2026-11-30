import { createHash } from "node:crypto";

/** Worker 读取固定资产时必须校验摘要；不一致直接失败关闭。 */
export function prototypeChecksumMatches(bytes: Uint8Array, expected: string): boolean {
  if (!/^sha256:[a-f0-9]{64}$/u.test(expected)) return false;
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}` === expected;
}
