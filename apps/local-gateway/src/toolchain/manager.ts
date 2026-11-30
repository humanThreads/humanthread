import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const NAME_PATTERN = /^(?:@[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?\/)?[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/u;

export interface ToolchainTool {
  readonly name: string;
  readonly version: string;
  readonly registry: string;
  readonly installedAt: string;
  readonly binPath: string;
}

export interface InstallNpmToolInput {
  readonly name: string;
  readonly version: string;
  readonly root: string;
  readonly registry: string;
  readonly now?: () => Date;
  readonly run?: (args: readonly string[]) => Promise<void>;
}

/**
 * L2 Agent/CLI 工具：网关直接从 npm registry 安装精确版本到共享 PVC。
 * 不经过平台包登记，调用方只传工具名与版本。
 */
export async function installNpmTool(input: InstallNpmToolInput): Promise<ToolchainTool> {
  if (!NAME_PATTERN.test(input.name)) throw new Error("toolchain_name_invalid");
  if (!VERSION_PATTERN.test(input.version)) throw new Error("toolchain_version_invalid");
  if (!input.registry.startsWith("http://") && !input.registry.startsWith("https://")) {
    throw new Error("toolchain_registry_invalid");
  }
  const target = join(input.root, directoryName(input.name), input.version);
  await mkdir(target, { recursive: true });
  const run = input.run ?? (async (args) => {
    await execFileAsync("npm", [...args], {
      cwd: target,
      timeout: 10 * 60_000,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env,
        HOME: target,
        npm_config_cache: join(target, ".npm-cache"),
      },
    });
  });
  await run([
    "install",
    "--prefix", target,
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    "--registry", input.registry,
    `${input.name}@${input.version}`,
  ]);
  const tool: ToolchainTool = {
    name: input.name,
    version: input.version,
    registry: input.registry,
    installedAt: (input.now ?? (() => new Date()))().toISOString(),
    binPath: join(target, "node_modules", ".bin", input.name.split("/").pop() ?? input.name),
  };
  await writeFile(join(target, "toolchain.json"), `${JSON.stringify(tool, null, 2)}\n`, "utf8");
  return tool;
}

export async function listInstalledTools(root: string): Promise<readonly ToolchainTool[]> {
  const tools: ToolchainTool[] = [];
  for (const name of await safeDirs(root)) {
    for (const version of await safeDirs(join(root, name))) {
      try {
        tools.push(JSON.parse(await readFile(join(root, name, version, "toolchain.json"), "utf8")) as ToolchainTool);
      } catch {
        // 未完成的安装目录不展示。
      }
    }
  }
  return tools.sort((left, right) =>
    left.name.localeCompare(right.name) || left.version.localeCompare(right.version));
}

function directoryName(name: string): string {
  return name.replace(/^@/u, "").replace("/", "--");
}

async function safeDirs(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
