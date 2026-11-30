import { z } from "zod";

/**
 * Both external harnesses are pinned to a version this repository verified
 * against the real protocol. An unpinned or drifting version fails closed
 * instead of silently changing the execution contract.
 */
export const harnessProviderSchema = z.enum(["deepseek", "claude"]);
export type HarnessProvider = z.infer<typeof harnessProviderSchema>;

export type HarnessVersionContract = {
  packageName: string;
  exactVersion: string;
  profile?: string;
};

export const HARNESS_VERSION_CONTRACTS = {
  deepseek: {
    packageName: "@deepseek-ai/dsh",
    exactVersion: "0.2.1-rc.2",
    profile: "acp",
  },
  claude: {
    packageName: "@anthropic-ai/claude-agent-sdk",
    exactVersion: "0.3.216",
  },
} as const satisfies Record<HarnessProvider, HarnessVersionContract>;

export type HarnessVersionVerification =
  | { ok: true }
  | {
    ok: false;
    code: "harness_version_missing" | "harness_version_mismatch";
    expected: string;
  };

export function verifyHarnessVersion(input: {
  provider: HarnessProvider;
  reportedVersion: string | null;
}): HarnessVersionVerification {
  const contract = HARNESS_VERSION_CONTRACTS[input.provider];
  const reported = input.reportedVersion?.trim() ?? "";
  if (!reported) {
    return { ok: false, code: "harness_version_missing", expected: contract.exactVersion };
  }
  if (reported !== contract.exactVersion) {
    return { ok: false, code: "harness_version_mismatch", expected: contract.exactVersion };
  }
  return { ok: true };
}
