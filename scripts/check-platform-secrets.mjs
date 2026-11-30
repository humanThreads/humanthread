import { readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SURFACES = [
  "apps/web/src/app/api/gateway",
  "apps/web/src/lib/local-gateway",
  "packages/shared/src/gateway-assignment.ts",
  "packages/shared/src/gateway-assignment.test.ts",
  "packages/shared/src/local-gateway.ts",
  "packages/shared/src/local-gateway.test.ts",
];
const RULES = [
  {
    rule: "model-key-value",
    pattern: /(?:\bsk-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_]*(?:API_KEY|AUTH_TOKEN)[A-Za-z0-9_]*\s*[:=]\s*["'`][^"'`\s]{12,})/u,
  },
  {
    rule: "private-key-value",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  },
  {
    rule: "database-dsn-value",
    pattern: /(?:mysql|mariadb|postgres(?:ql)?):\/\/[^/\s:@]+:[^/\s@]+@[^/\s]+/iu,
  },
];
const RECOVERABLE_FIELD = /^(?:apiKey|bootstrapToken|credentialValue|encryptedValue|environment|privateKey)$/u;

export function scanPlatformSecretPaths({ root = ROOT } = {}) {
  void root;
  return [...SURFACES];
}

export async function scanPlatformSecrets({ root = ROOT } = {}) {
  const findings = [];
  const files = [];
  for (const surface of SURFACES) {
    await collectFiles({ root, path: surface, files });
  }

  for (const file of files.sort()) {
    const content = await readFile(join(root, file), "utf8");
    const lines = content.split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
      const fieldMatch = /^\s*(?:[,{]\s*)?([A-Za-z_$][A-Za-z0-9_$]*)\s*:/u.exec(line);
      if (
        fieldMatch?.[1]
        && RECOVERABLE_FIELD.test(fieldMatch[1])
        && !isEmptyContractLiteral(line)
        && !isForbiddenFieldMutator(file, line, lines, index)
      ) {
        findings.push({
          path: file,
          line: index + 1,
          field: fieldMatch[1],
          rule: "recoverable-secret-field",
        });
      }
      for (const rule of RULES) {
        if (rule.pattern.test(line)) {
          findings.push({
            path: file,
            line: index + 1,
            field: fieldMatch?.[1] ?? "value",
            rule: rule.rule,
          });
        }
      }
    }
  }

  return { ok: findings.length === 0, findings };
}

/**
 * `apiKey: z.literal("")` is the explicit contract marker that gateway-bound
 * execution credentials are always empty. It is a schema assertion, not a
 * recoverable field, and must not be treated as a leaked secret value.
 */
function isEmptyContractLiteral(line) {
  return /^\s*(?:[,{]\s*)?apiKey\s*:\s*z\.literal\(["'`]{2}\)/u.test(line);
}

function isForbiddenFieldMutator(file, line, lines, index) {
  if (!file.endsWith(".test.ts") && !file.endsWith(".test.mjs")) return false;
  if (/forbiddenFields|for the field of|for \(const field of/.test(line)) {
    return true;
  }
  const previous = lines.slice(Math.max(0, index - 2), index).join("\n");
  if (/for \(const field of/.test(previous)) return true;

  const prior = lines.slice(0, index).join("\n");
  const loopStart = prior.lastIndexOf("for (const forbidden of [");
  if (loopStart < 0) return false;
  const loopEnd = lines.slice(index).findIndex((candidate) => /^\s*\]\)/u.test(candidate));
  if (loopEnd < 0) return false;
  const loopPrefix = lines.slice(0, index).join("\n").slice(loopStart);
  const openArrays = (loopPrefix.match(/\[/gu) ?? []).length - (loopPrefix.match(/\]/gu) ?? []).length;
  return openArrays > 0;
}

async function collectFiles({ root, path, files }) {
  const target = join(root, path);
  let targetStat;
  try {
    targetStat = await stat(target);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (targetStat.isFile()) {
    files.push(relative(root, target));
    return;
  }
  if (!targetStat.isDirectory()) return;
  const { readdir } = await import("node:fs/promises");
  for (const entry of await readdir(target, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    await collectFiles({ root, path: join(path, entry.name), files });
  }
}

async function main() {
  const result = await scanPlatformSecrets();
  if (result.ok) {
    console.log("platform_secret_scan_ok");
    return;
  }
  for (const finding of result.findings) {
    console.error(`${finding.rule} ${finding.path}:${finding.line} field=${finding.field}`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
