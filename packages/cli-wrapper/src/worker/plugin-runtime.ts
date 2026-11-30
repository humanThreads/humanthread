import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import {
  pluginExecutionRequestSchema,
  pluginExecutionResultSchema,
  type PluginExecutionRequest,
  type PluginExecutionResult,
} from "@humanthread/shared";
import Ajv2020, { type AnySchema } from "ajv/dist/2020.js";
import JSZip from "jszip";

const PLUGIN_PROTOCOL_VERSION = 1 as const;
const MAX_STDOUT_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;
const DEFAULT_TERMINATION_GRACE_MS = 250;
const SAFE_ENVIRONMENT_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"] as const;
const NODE_PERMISSION_FLAGS = ["--permission"] as const;
const DEFAULT_MAX_PLUGIN_FILES = 2_000;
const MAX_PLUGIN_BYTES = 256 * 1024 * 1024;

export type PluginRunOutcome = {
  result: PluginExecutionResult;
  events: Array<{ sequence: number; eventType: string; payload: unknown }>;
  stdoutBytes: number;
  stderrTail: string;
  durationMs: number;
};

export type RunPluginProcessInput = {
  pluginRoot: string;
  entry: string;
  request: PluginExecutionRequest;
  outputSchema: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  environment?: Record<string, string | undefined>;
  terminationGraceMs?: number;
};

export type ExtractPluginArchiveInput = {
  archivePath: string;
  destination: string;
  expectedArchiveSha256: string;
  maxBytes?: number;
  maxFiles?: number;
};

export type InspectCachedPluginPackageInput = {
  archivePath: string;
  packageRoot: string;
};

/** Removes an extracted package without requiring its read-only directories to be writable first. */
export async function removePluginPackage(directory: string): Promise<void> {
  const root = resolve(directory);
  const restore = async (target: string): Promise<void> => {
    await chmod(target, 0o700).catch(() => undefined);
    const children = await readdir(target, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (child.isDirectory()) await restore(resolve(target, child.name));
    }
  };
  await restore(root);
  await rm(root, { recursive: true, force: true });
}

type PluginRuntimeErrorCode =
  | "plugin_entry_outside_root"
  | "plugin_entry_missing"
  | "plugin_timeout"
  | "plugin_cancelled"
  | "plugin_process_crashed"
  | "plugin_protocol_error"
  | "plugin_result_invalid"
  | "plugin_archive_mismatch"
  | "plugin_archive_invalid";

export class PluginRuntimeError extends Error {
  constructor(public readonly code: PluginRuntimeErrorCode, message: string) {
    super(message);
    this.name = "PluginRuntimeError";
  }
}

export function validatePluginJsonSchema(schema: unknown, value: unknown): { ok: true } | { ok: false; errors: string[] } {
  try {
    const validate = new Ajv2020({ allErrors: true, strict: true }).compile(schema as AnySchema);
    if (validate(value)) return { ok: true };
    return {
      ok: false,
      errors: (validate.errors ?? []).map((error) => (
        `${error.instancePath || "/"}: ${error.message ?? "JSON Schema validation failed"} (${error.keyword})`
      )),
    };
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : "Invalid JSON Schema"] };
  }
}

/**
 * Validates the archive inventory before writing any entry. The SDK remains
 * the authority for content digests, signatures, schemas, and manifest shape;
 * extraction only materializes the already-inspected regular files.
 */
export async function extractPluginArchive(input: ExtractPluginArchiveInput): Promise<void> {
  const bytes = await readFile(input.archivePath);
  const archiveSha256 = createHash("sha256").update(bytes).digest("hex");
  if (archiveSha256 !== input.expectedArchiveSha256) {
    throw new PluginRuntimeError("plugin_archive_mismatch", "Plugin archive digest does not match the frozen claim");
  }
  const archive = await JSZip.loadAsync(bytes).catch(() => {
    throw new PluginRuntimeError("plugin_archive_invalid", "Plugin archive is corrupt or is not a ZIP archive");
  });
  const entries = Object.values(archive.files);
  if (entries.length > (input.maxFiles ?? DEFAULT_MAX_PLUGIN_FILES) + 2) {
    throw new PluginRuntimeError("plugin_archive_invalid", "Plugin archive contains too many files");
  }
  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    if (entry.unsafeOriginalName !== undefined && entry.unsafeOriginalName !== entry.name) {
      throw new PluginRuntimeError("plugin_archive_invalid", "Plugin archive contains an unsafe path");
    }
    assertArchivePath(entry.name);
    // JSZip exposes DOS mode bits separately from Unix permissions. Reject all
    // symlinks/devices before a byte reaches the filesystem.
    const unixPermissions = Reflect.get(entry, "unixPermissions") as number | null | undefined;
    if (typeof unixPermissions === "number" && (unixPermissions & 0o170000) !== 0 && (unixPermissions & 0o170000) !== 0o100000) {
      throw new PluginRuntimeError("plugin_archive_invalid", "Plugin archive contains a non-regular file");
    }
    const content = await entry.async("nodebuffer");
    totalBytes += content.byteLength;
    if (totalBytes > (input.maxBytes ?? MAX_PLUGIN_BYTES)) {
      throw new PluginRuntimeError("plugin_archive_invalid", "Plugin archive exceeds its uncompressed size limit");
    }
  }
  assertCaseInsensitiveUnique(entries.filter((entry) => !entry.dir).map((entry) => entry.name));
  await mkdir(input.destination, { recursive: true, mode: 0o700 });
  const directories = new Set<string>();
  for (const entry of entries) {
    if (entry.dir) continue;
    const target = safeArchiveTarget(input.destination, entry.name);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, await entry.async("nodebuffer"), { mode: 0o600, flag: "wx" });
    let directory = dirname(target);
    while (directory.startsWith(resolve(input.destination))) {
      directories.add(directory);
      if (directory === resolve(input.destination)) break;
      directory = dirname(directory);
    }
  }
  await Promise.all([...directories].map((directory) => chmod(directory, 0o500)));
  await chmod(resolve(input.destination), 0o500);
}

export async function inspectCachedPluginPackage(input: InspectCachedPluginPackageInput): Promise<boolean> {
  const bytes = await readFile(input.archivePath).catch(() => null);
  if (!bytes) return false;
  const archive = await JSZip.loadAsync(bytes).catch(() => null);
  if (!archive) return false;
  const expected = Object.values(archive.files).filter((entry) => !entry.dir);
  const actual: Array<{ path: string; content: Buffer }> = [];
  const visit = async (directory: string, prefix: string): Promise<boolean> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => null);
    if (!entries) return false;
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!await visit(resolve(directory, entry.name), path)) return false;
      } else if (entry.isFile()) {
        const content = await readFile(resolve(directory, entry.name)).catch(() => null);
        if (!content) return false;
        actual.push({ path, content });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!await visit(input.packageRoot, "") || actual.length !== expected.length) return false;
  const actualByPath = new Map(actual.map((file) => [file.path, file.content]));
  for (const entry of expected) {
    const content = actualByPath.get(entry.name);
    if (!content || !content.equals(await entry.async("nodebuffer"))) return false;
  }
  return true;
}

export async function runPluginProcess(input: RunPluginProcessInput): Promise<PluginRunOutcome> {
  const request = pluginExecutionRequestSchema.parse(input.request);
  if (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 10 * 60 * 1_000) {
    throw new PluginRuntimeError("plugin_protocol_error", "Plugin timeout is invalid");
  }
  if (input.signal?.aborted) throw new PluginRuntimeError("plugin_cancelled", "Plugin execution was cancelled");
  const entry = await resolvePluginEntry(input.pluginRoot, input.entry);
  const workDirectory = await realpath(await mkdtemp(resolve(tmpdir(), "humanthread-plugin-work-")));
  const startedAt = Date.now();
  const environment = minimalEnvironment(input.environment);
  environment.HOME = workDirectory;
  environment.TMPDIR = workDirectory;
  const pluginRoot = await realpath(input.pluginRoot);
  const child = spawn(process.execPath, permissionArguments(entry, pluginRoot, workDirectory), {
    cwd: workDirectory,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
  const state = {
    stdoutBytes: 0,
    stderr: "",
    events: [] as PluginRunOutcome["events"],
    result: null as PluginExecutionResult | null,
    ready: false,
    settled: false,
  };
  let protocolError: PluginRuntimeError | null = null;
  const finish = makeFinish(child, input.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS);

  const completion = new Promise<PluginRunOutcome>((resolveOutcome, reject) => {
    const fail = (error: PluginRuntimeError) => {
      if (state.settled) return;
      protocolError ??= error;
      finish("SIGTERM");
    };
    const timer = setTimeout(() => fail(new PluginRuntimeError("plugin_timeout", "Plugin execution timed out")), input.timeoutMs);
    const onAbort = () => fail(new PluginRuntimeError("plugin_cancelled", "Plugin execution was cancelled"));
    input.signal?.addEventListener("abort", onAbort, { once: true });

    let stdoutBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      state.stdoutBytes += Buffer.byteLength(chunk, "utf8");
      if (state.stdoutBytes > MAX_STDOUT_BYTES) {
        fail(new PluginRuntimeError("plugin_protocol_error", "Plugin protocol output exceeded its limit"));
        return;
      }
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf("\n");
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/u, "");
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (!line) {
          fail(new PluginRuntimeError("plugin_protocol_error", "Plugin emitted an empty protocol message"));
          return;
        }
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          fail(new PluginRuntimeError("plugin_protocol_error", "Plugin emitted invalid protocol JSON"));
          return;
        }
        try {
          handleMessage(message);
        } catch (error) {
          fail(error instanceof PluginRuntimeError
            ? error
            : new PluginRuntimeError("plugin_protocol_error", "Plugin emitted an invalid protocol message"));
          return;
        }
        newline = stdoutBuffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      state.stderr = `${state.stderr}${chunk.toString("utf8")}`.slice(-MAX_STDERR_BYTES);
    });
    child.on("error", () => fail(new PluginRuntimeError("plugin_process_crashed", "Plugin process could not be started")));
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      if (state.settled) return;
      state.settled = true;
      void rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
      if (protocolError) {
        reject(protocolError);
        return;
      }
      if (!state.result) {
        reject(new PluginRuntimeError("plugin_process_crashed", `Plugin process exited before a result (${code ?? signal ?? "unknown"})`));
        return;
      }
      const schema = validatePluginJsonSchema(input.outputSchema, state.result.output);
      if (!schema.ok) {
        reject(new PluginRuntimeError("plugin_result_invalid", "Plugin output does not satisfy the node output schema"));
        return;
      }
      resolveOutcome({
        result: state.result,
        events: state.events,
        stdoutBytes: state.stdoutBytes,
        stderrTail: state.stderr,
        durationMs: Date.now() - startedAt,
      });
    });

    function handleMessage(message: unknown) {
      if (!isRecord(message) || message.protocolVersion !== PLUGIN_PROTOCOL_VERSION) {
        throw new PluginRuntimeError("plugin_protocol_error", "Plugin protocol version is invalid");
      }
      assertIdentity(message, request);
      if (message.type === "ready") {
        if (state.ready) throw new PluginRuntimeError("plugin_protocol_error", "Plugin sent duplicate ready messages");
        state.ready = true;
        child.stdin.write(`${JSON.stringify({
          type: "execute",
          requestId: request.requestId,
          attemptId: request.attemptId,
          packageId: request.packageId,
          version: request.version,
          digest: request.digest,
          nodeType: request.nodeType,
          projectGrantId: request.projectGrantId,
          input: request.input,
          config: request.config,
          ...(request.resume === undefined ? {} : { resume: request.resume }),
        })}\n`);
        return;
      }
      if (message.type === "event") {
        assertIdentity(message, request);
        if (!state.ready || !Number.isInteger(message.sequence) || message.sequence !== state.events.length + 1) {
          throw new PluginRuntimeError("plugin_protocol_error", "Plugin event sequence is invalid");
        }
        if (typeof message.eventType !== "string" || !/^[a-z][a-z0-9._-]{0,95}$/u.test(message.eventType)) {
          throw new PluginRuntimeError("plugin_protocol_error", "Plugin event type is invalid");
        }
        state.events.push({ sequence: message.sequence, eventType: message.eventType, payload: message.payload });
        return;
      }
      if (message.type === "result") {
        assertIdentity(message, request);
        if (!state.ready) throw new PluginRuntimeError("plugin_protocol_error", "Plugin sent a result before initialization");
        if (state.result) throw new PluginRuntimeError("plugin_protocol_error", "Plugin sent duplicate result messages");
        const parsed = pluginExecutionResultSchema.safeParse(message.result);
        if (!parsed.success) throw new PluginRuntimeError("plugin_result_invalid", "Plugin result does not satisfy the result contract");
        state.result = parsed.data;
        finish("SIGTERM");
        return;
      }
      if (message.type === "cancelled") {
        if (!state.ready) throw new PluginRuntimeError("plugin_protocol_error", "Plugin cancelled before initialization");
        protocolError = new PluginRuntimeError("plugin_cancelled", "Plugin acknowledged cancellation");
        finish("SIGTERM");
        return;
      }
      throw new PluginRuntimeError("plugin_protocol_error", "Plugin emitted an unknown message type");
    }
  });

  child.stdin.write(`${JSON.stringify({ type: "initialize", ...request })}\n`);
  return completion;
}

async function resolvePluginEntry(pluginRoot: string, entry: string): Promise<string> {
  const root = await realpath(pluginRoot).catch(() => {
    throw new PluginRuntimeError("plugin_entry_missing", "Plugin root is unavailable");
  });
  const unresolved = resolve(root, entry);
  const unresolvedPath = relative(root, unresolved);
  if (!unresolvedPath || unresolvedPath.startsWith("..") || isAbsolute(unresolvedPath)) {
    throw new PluginRuntimeError("plugin_entry_outside_root", "Plugin entry escapes the plugin root");
  }
  const candidate = await realpath(resolve(root, entry)).catch(() => {
    throw new PluginRuntimeError("plugin_entry_missing", "Plugin entry is unavailable");
  });
  const path = relative(root, candidate);
  if (!path || path.startsWith("..") || isAbsolute(path)) {
    throw new PluginRuntimeError("plugin_entry_outside_root", "Plugin entry escapes the plugin root");
  }
  return candidate;
}

function minimalEnvironment(source: Record<string, string | undefined> | undefined): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENVIRONMENT_KEYS) {
    const value = source?.[key];
    if (value) environment[key] = value;
  }
  return environment;
}

function assertArchivePath(path: string): void {
  if (
    !path
    || path.startsWith("/")
    || path.includes("\\")
    || /^[a-z]:/iu.test(path)
    || /[\0-\x1f\x7f]/u.test(path)
    || path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new PluginRuntimeError("plugin_archive_invalid", "Plugin archive contains an unsafe path");
  }
}

function assertCaseInsensitiveUnique(paths: string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    const normalized = path.toLowerCase();
    if (seen.has(normalized)) {
      throw new PluginRuntimeError("plugin_archive_invalid", "Plugin archive contains paths that differ only by case");
    }
    seen.add(normalized);
  }
}

function safeArchiveTarget(root: string, path: string): string {
  assertArchivePath(path);
  const target = resolve(root, ...path.split("/"));
  const relativeTarget = relative(resolve(root), target);
  if (!relativeTarget || relativeTarget.startsWith("..") || isAbsolute(relativeTarget)) {
    throw new PluginRuntimeError("plugin_archive_invalid", "Plugin archive path escapes its extraction root");
  }
  return target;
}

function permissionArguments(entry: string, pluginRoot: string, workDirectory: string): string[] {
  return [
    ...NODE_PERMISSION_FLAGS,
    ...nodeRuntimeReadPaths().map((path) => `--allow-fs-read=${path}`),
    `--allow-fs-read=${pluginRoot}`,
    `--allow-fs-read=${workDirectory}`,
    `--allow-fs-write=${workDirectory}`,
    "--enable-source-maps",
    entry,
  ];
}

function nodeRuntimeReadPaths(): string[] {
  const executable = resolve(process.execPath);
  return [
    dirname(executable),
    resolve(dirname(executable), ".."),
    resolve(dirname(executable), "..", "lib"),
  ];
}

function assertIdentity(message: Record<string, unknown>, request: PluginExecutionRequest) {
  if (
    message.requestId !== request.requestId
    || message.attemptId !== request.attemptId
    || message.packageId !== request.packageId
    || message.version !== request.version
    || message.digest !== request.digest
    || message.nodeType !== request.nodeType
  ) throw new PluginRuntimeError("plugin_protocol_error", "Plugin response identity does not match the request");
}

function makeFinish(child: ReturnType<typeof spawn>, graceMs: number) {
  let requested = false;
  return (signal: NodeJS.Signals) => {
    if (requested || child.exitCode !== null) return;
    requested = true;
    child.kill(signal);
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, graceMs);
    timer.unref();
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pluginRequestDigest(request: PluginExecutionRequest): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(pluginExecutionRequestSchema.parse(request))).digest("hex")}`;
}
