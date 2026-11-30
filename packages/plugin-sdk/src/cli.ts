#!/usr/bin/env node

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { inspectPluginPackage, packPluginPackage, PluginPackageError } from "./package";
import { initPluginProject, validatePluginProject } from "./project";

type Output = {
  stdout: string[];
  stderr: string[];
};

const HELP = `HumanThread plugin tooling

Usage:
  ht-plugin init <directory> --package-id <id> --display-name <name> --node-type <namespace.name@version> [--runtime worker_process|platform_container|remote_connector] [--json]
  ht-plugin validate <directory> [--json]
  ht-plugin pack <directory> --output <file.htplugin> [--json]
  ht-plugin inspect <file.htplugin> [--json]
  ht-plugin keygen --out <private-key.pem> [--public-out <public.jwk.json>] [--key-id <id>] [--json]
  ht-plugin sign <file.htplugin> --private-key <private-key.pem> --key-id <id> [--out <signature.json>] [--json]
  ht-plugin dev <directory> --node-type <namespace.name@version> [--input <json-file>] [--timeout <ms>] [--json]
  ht-plugin help

The tool runs offline and never contacts a marketplace or HumanThread service.`;

export async function runPluginCli(argv: string[], output: Output = {
  stdout: [],
  stderr: [],
}): Promise<number> {
  try {
    const parsed = parseArguments(argv);
    if (parsed.command === "help") {
      output.stdout.push(HELP);
      return 0;
    }
    if (parsed.command === "init") {
      const result = await initPluginProject({
        directory: requiredPositional(parsed.positionals, 0, "directory"),
        packageId: requiredFlag(parsed.flags, "package-id"),
        displayName: requiredFlag(parsed.flags, "display-name"),
        nodeType: requiredFlag(parsed.flags, "node-type"),
        runtimeKind: runtimeKind(parsed.flags.get("runtime") ?? "worker_process"),
      });
      printResult(output, parsed.json, result, `Initialized ${result.packageId} at ${result.directory}`);
      return 0;
    }
    if (parsed.command === "validate") {
      const result = await validatePluginProject({ directory: requiredPositional(parsed.positionals, 0, "directory") });
      printResult(output, parsed.json, result, `Valid ${result.packageId}@${result.version}: ${result.nodes.join(", ")}`);
      return 0;
    }
    if (parsed.command === "pack") {
      const directory = resolve(requiredPositional(parsed.positionals, 0, "directory"));
      const archive = resolve(requiredFlag(parsed.flags, "output"));
      const result = await packPluginPackage({ directory, output: archive });
      const payload = { archive, digest: result.digest, packageId: result.manifest.packageId, version: result.manifest.version, files: result.files };
      printResult(output, parsed.json, payload, `Packed ${payload.packageId}@${payload.version}\nDigest: ${payload.digest}\nArchive: ${archive}`);
      return 0;
    }
    if (parsed.command === "keygen") {
      const { generatePublisherKeyPair } = await import("./signing");
      const privateOut = resolve(requiredFlag(parsed.flags, "out"));
      const keyPair = generatePublisherKeyPair();
      await mkdir(dirname(privateOut), { recursive: true });
      // 私钥文件仅本机可读，绝不能提交到仓库或上传。
      await writeFile(privateOut, keyPair.privateKeyPem, { mode: 0o600 });
      const publicOut = parsed.flags.get("public-out");
      if (publicOut) {
        const target = resolve(publicOut);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, `${JSON.stringify(keyPair.publicKeyJwk, null, 2)}\n`);
      }
      const payload = {
        privateKeyPath: privateOut,
        ...(publicOut ? { publicKeyPath: resolve(publicOut) } : {}),
        fingerprint: keyPair.fingerprint,
        keyId: parsed.flags.get("key-id") ?? keyPair.fingerprint.slice(0, 16),
        publicKeyJwk: keyPair.publicKeyJwk,
      };
      printResult(output, parsed.json, payload,
        `Generated ed25519 key pair\nPrivate key: ${payload.privateKeyPath}\nFingerprint: ${payload.fingerprint}\nKey id: ${payload.keyId}`);
      return 0;
    }
    if (parsed.command === "sign") {
      const { signPluginPackageDigest } = await import("./signing");
      const archive = resolve(requiredPositional(parsed.positionals, 0, "archive"));
      const inspected = await inspectPluginPackage(archive);
      const privateKeyPem = await readFile(resolve(requiredFlag(parsed.flags, "private-key")), "utf8");
      const signature = signPluginPackageDigest({
        digest: inspected.digest,
        privateKeyPem,
        keyId: requiredFlag(parsed.flags, "key-id"),
      });
      const outPath = parsed.flags.get("out");
      if (outPath) {
        const target = resolve(outPath);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, `${JSON.stringify(signature, null, 2)}\n`);
      }
      const payload = { archive, digest: inspected.digest, signature, ...(outPath ? { signaturePath: resolve(outPath) } : {}) };
      printResult(output, parsed.json, payload,
        `Signed ${inspected.manifest.packageId}@${inspected.manifest.version}\nDigest: ${inspected.digest}\nSignature: ${signature.value}${outPath ? `\nWritten: ${payload.signaturePath}` : ""}`);
      return 0;
    }
    if (parsed.command === "dev") {
      const { runPluginNodeLocally } = await import("./dev-runner");
      const directory = resolve(requiredPositional(parsed.positionals, 0, "directory"));
      const inputPath = parsed.flags.get("input");
      const payloadInput = inputPath ? JSON.parse(await readFile(resolve(inputPath), "utf8")) : {};
      const timeout = Number(parsed.flags.get("timeout") ?? "15000");
      const result = await runPluginNodeLocally({
        directory,
        nodeType: requiredFlag(parsed.flags, "node-type"),
        input: payloadInput,
        ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
      });
      if (!result.ok) {
        // 只打印一次，且以非 0 退出码返回，便于 CI/脚本判断失败。
        output.stderr.push(`${result.code}: ${result.message}`);
        return 1;
      }
      const payload = { ok: true, status: result.result.status, output: result.result.output, durationMs: result.durationMs };
      printResult(output, parsed.json, payload,
        `Node ${result.result.status} in ${result.durationMs}ms\n${JSON.stringify(result.result.output ?? null, null, 2)}`);
      return 0;
    }
    if (parsed.command === "inspect") {
      const archive = resolve(requiredPositional(parsed.positionals, 0, "archive"));
      const result = await inspectPluginPackage(archive);
      const payload = { archive, digest: result.digest, packageId: result.manifest.packageId, version: result.manifest.version, files: result.files };
      printResult(output, parsed.json, payload, `Inspected ${payload.packageId}@${payload.version}\nDigest: ${payload.digest}\nFiles: ${payload.files.length}`);
      return 0;
    }
    throw Object.assign(new Error("Unknown plugin command"), { code: "invalid_arguments" });
  } catch (error) {
    const code = error instanceof PluginPackageError
      ? error.code
      : typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : "plugin_command_failed";
    const message = error instanceof Error ? error.message : "Plugin command failed";
    if (argv.includes("--json")) output.stderr.push(JSON.stringify({ ok: false, code, message }));
    else output.stderr.push(`${code}: ${message}`);
    return 1;
  }
}

type ParsedArguments = {
  command: "help" | "init" | "validate" | "pack" | "inspect" | "keygen" | "sign" | "dev";
  positionals: string[];
  flags: Map<string, string>;
  json: boolean;
};

function parseArguments(argv: string[]): ParsedArguments {
  const command = argv[0];
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    return { command: "help", positionals: [], flags: new Map(), json: false };
  }
  if (!["init", "validate", "pack", "inspect", "keygen", "sign", "dev"].includes(command)) {
    throw Object.assign(new Error(`Unknown command: ${command}`), { code: "invalid_arguments" });
  }
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  let json = false;
  for (let index = 1; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (value === "--json") {
      json = true;
      continue;
    }
    if (value.startsWith("--")) {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw Object.assign(new Error(`Missing value for ${value}`), { code: "invalid_arguments" });
      flags.set(value.slice(2), next);
      index += 1;
      continue;
    }
    positionals.push(value);
  }
  return {
    command: command as ParsedArguments["command"],
    positionals,
    flags,
    json,
  };
}

function requiredPositional(positionals: string[], index: number, name: string): string {
  const value = positionals[index];
  if (!value) throw Object.assign(new Error(`${name} is required`), { code: "invalid_arguments" });
  return value;
}

function requiredFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name)?.trim();
  if (!value) throw Object.assign(new Error(`--${name} is required`), { code: "invalid_arguments" });
  return value;
}

function runtimeKind(value: string): "worker_process" | "platform_container" | "remote_connector" {
  if (value === "worker_process" || value === "platform_container" || value === "remote_connector") return value;
  throw Object.assign(new Error(`Unsupported runtime: ${value}`), { code: "invalid_arguments" });
}

function printResult(output: Output, json: boolean, value: unknown, message: string): void {
  output.stdout.push(json ? JSON.stringify(value) : message);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const output: Output = { stdout: [], stderr: [] };
  const code = await runPluginCli(process.argv.slice(2), output);
  for (const line of output.stdout) process.stdout.write(`${line}\n`);
  for (const line of output.stderr) process.stderr.write(`${line}\n`);
  process.exitCode = code;
}
