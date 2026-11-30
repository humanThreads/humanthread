import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  pluginManifestSchema,
  pluginRelativePathSchema,
  type PluginManifest,
} from "./manifest";
import { PluginPackageError } from "./package";

export type InitPluginProjectInput = {
  directory: string;
  packageId: string;
  displayName: string;
  nodeType: string;
  runtimeKind: "worker_process" | "platform_container" | "remote_connector";
};

export type InitPluginProjectResult = {
  directory: string;
  packageId: string;
  files: string[];
};

export type ValidatePluginProjectResult = {
  packageId: string;
  version: string;
  nodes: string[];
  files: string[];
};

export async function initPluginProject(input: InitPluginProjectInput): Promise<InitPluginProjectResult> {
  const root = resolve(input.directory);
  await mkdir(root, { recursive: true });
  const existing = await readdir(root);
  if (existing.length > 0) throw new PluginPackageError("target_not_empty", "Plugin project target directory must be empty");

  const executionTarget = input.runtimeKind === "worker_process" ? "worker" : "platform";
  const files: Record<string, string> = {
    "LICENSE": "Apache License\nVersion 2.0, January 2004\n",
    "README.md": `# ${input.displayName}\n\nOffline HumanThread extension plugin.\n`,
    "dist/index.js": `import { createInterface } from "node:readline";

export async function execute(input) {
  return { status: "completed", outcome: "success", output: input };
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = null;
for await (const line of lines) {
  const message = JSON.parse(line);
  if (message.type === "initialize") {
    initialized = message;
    process.stdout.write(\`\${JSON.stringify({
      protocolVersion: 1,
      type: "ready",
      requestId: message.requestId,
      attemptId: message.attemptId,
      packageId: message.packageId,
      version: message.version,
      digest: message.digest,
      nodeType: message.nodeType,
      capabilities: [],
    })}\\n\`);
  } else if (message.type === "execute" && initialized) {
    const result = await execute(message.input);
    process.stdout.write(\`\${JSON.stringify({
      protocolVersion: 1,
      type: "result",
      requestId: message.requestId,
      attemptId: message.attemptId,
      packageId: message.packageId,
      version: message.version,
      digest: message.digest,
      nodeType: message.nodeType,
      result,
    })}\\n\`);
  }
}
`,
    "schemas/input.json": `${JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }, null, 2)}\n`,
    "schemas/output.json": `${JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }, null, 2)}\n`,
    "schemas/config.json": `${JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }, null, 2)}\n`,
    "schemas/ui.json": `${JSON.stringify({ type: "object" }, null, 2)}\n`,
  };
  await Promise.all(Object.entries(files).map(async ([path, content]) => {
    const target = join(root, ...path.split("/"));
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }));

  const schemaRef = async (path: string) => ({
    path,
    dialect: "2020-12" as const,
    digest: sha256(await readFile(join(root, ...path.split("/")))),
  });
  const manifest = pluginManifestSchema.parse({
    schemaVersion: 1,
    packageId: input.packageId,
    version: "0.1.0",
    displayName: input.displayName,
    description: `${input.displayName} extension nodes`,
    license: { spdx: "Apache-2.0", redistributable: true, licenseFile: "LICENSE" },
    publisher: { id: "local", displayName: "Local publisher" },
    compatibleHumanThreadVersions: { min: "0.1.0" },
    runtime: {
      kind: input.runtimeKind,
      protocolVersion: 1,
      entry: "dist/index.js",
      ...(input.runtimeKind === "platform_container"
        ? { image: "registry.example.invalid/plugin@sha256:" + "0".repeat(64) }
        : {}),
    },
    nodes: [{
      nodeType: input.nodeType,
      displayName: input.displayName,
      description: `${input.displayName} extension node`,
      executionTarget,
      inputSchema: await schemaRef("schemas/input.json"),
      outputSchema: await schemaRef("schemas/output.json"),
      configSchema: await schemaRef("schemas/config.json"),
      uiSchema: await schemaRef("schemas/ui.json"),
      permissions: ["workspace.read"],
      resourceRequirements: { timeoutMs: 60_000 },
      retryPolicy: { maxAttempts: 1, backoff: "none", idempotency: "safe" },
      costPolicy: { meter: "none" },
    }],
    integrity: { digest: `sha256:${"0".repeat(64)}` },
  });
  await writeFile(join(root, "humanthread-plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { directory: root, packageId: manifest.packageId, files: [...Object.keys(files), "humanthread-plugin.json"].sort() };
}

export async function validatePluginProject(input: { directory: string }): Promise<ValidatePluginProjectResult> {
  const root = resolve(input.directory);
  const manifestText = await readFile(join(root, "humanthread-plugin.json"), "utf8").catch(() => {
    throw new PluginPackageError("missing_manifest", "Plugin project has no manifest");
  });
  let value: unknown;
  try {
    value = JSON.parse(manifestText);
  } catch {
    throw new PluginPackageError("invalid_manifest_json", "Plugin manifest is not valid JSON");
  }
  const parsed = pluginManifestSchema.safeParse(value);
  if (!parsed.success) throw new PluginPackageError("invalid_manifest", parsed.error.issues[0]?.message ?? "Plugin manifest is invalid");
  const manifest = parsed.data;
  const files = await collectFiles(root);
  const referenced = [
    manifest.runtime.entry,
    manifest.license.licenseFile,
    manifest.integrity.signature,
    ...manifest.nodes.flatMap((node) => [node.inputSchema.path, node.outputSchema.path, node.configSchema.path, node.uiSchema.path]),
  ].filter((path): path is string => path !== undefined);
  for (const path of new Set(referenced)) {
    pluginRelativePathSchema.parse(path);
    if (!files.includes(path)) throw new PluginPackageError("missing_package_file", `Manifest references a missing file: ${path}`);
    assertSchemaDigest(manifest, path, await readFile(join(root, ...path.split("/"))));
  }
  return {
    packageId: manifest.packageId,
    version: manifest.version,
    nodes: manifest.nodes.map((node) => node.nodeType),
    files,
  };
}

async function collectFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const visit = async (directory: string, prefix: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new PluginPackageError("symlink_not_allowed", "Plugin project cannot contain symbolic links");
      if (entry.isDirectory()) await visit(join(directory, entry.name), path);
      else if (entry.isFile()) files.push(path);
      else throw new PluginPackageError("unsupported_package_entry", "Plugin project contains a non-regular file");
    }
  };
  await visit(root, "");
  return files.sort((left, right) => left.localeCompare(right, "en-US"));
}

function assertSchemaDigest(manifest: PluginManifest, path: string, content: Buffer): void {
  const refs = manifest.nodes.flatMap((node) => [node.inputSchema, node.outputSchema, node.configSchema, node.uiSchema]);
  const ref = refs.find((candidate) => candidate.path === path);
  if (ref && ref.digest !== sha256(content)) {
    throw new PluginPackageError("file_digest_mismatch", `File digest does not match manifest: ${path}`);
  }
}

function sha256(content: Buffer): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}
