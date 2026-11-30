import type { AgentProvider } from "@humanthread/shared";
import { spawn as nodeSpawn } from "node:child_process";
import { createInterface } from "node:readline";

import { createClaudeWorkerHarness, type ClaudeMessage, type ClaudeQuery } from "./claude-harness";
import { createDeepSeekWorkerHarness, type DeepSeekSpawn } from "./deepseek-harness";

const defaultDeepSeekSpawn: DeepSeekSpawn = ({ cwd, executable, args, environment, signal }) => {
  const child = nodeSpawn(executable, args, {
    cwd,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("error", () => resolve({ code: null, signal: null }));
    child.once("exit", (code, signalName) => resolve({ code, signal: signalName }));
  });
  const kill = (name: NodeJS.Signals) => {
    try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, name); else child.kill(name); } catch { /* already exited */ }
  };
  let cancelling = false;
  const cancel = () => {
    if (cancelling) return; cancelling = true;
    kill("SIGTERM");
    const timer = setTimeout(() => kill("SIGKILL"), 5_000);
    void exited.finally(() => { clearTimeout(timer); kill("SIGKILL"); });
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const stdout = createInterface({ input: child.stdout });
  const stderr = createInterface({ input: child.stderr });
  return {
    stdout: (async function* () {
      for await (const line of stdout) yield `${line}\n`;
    })(),
    stderr: (async function* () {
      for await (const line of stderr) yield `${line}\n`;
    })(),
    write(chunk) {
      child.stdin.write(chunk);
    },
    wait: () => exited,
    cancel,
  };
};

const claudeSdkQuery: ClaudeQuery = async function* ({ prompt, options }) {
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  for await (const message of sdk.query({ prompt, options } as never)) {
    yield message as ClaudeMessage;
  }
};

export type WorkerNormalizedRunEvent =
  | { type: "run.started"; providerSessionId?: string; providerTransport: "deepseek_acp" | "claude_sdk" }
  | { type: "agent.message.completed"; text: string }
  | { type: "tool.requested" | "tool.started" | "tool.completed"; tool: string; payload: unknown }
  | { type: "approval.requested"; payload: unknown }
  | { type: "checkpoint.created"; payload: unknown }
  | { type: "artifact.produced"; payload: unknown }
  | { type: "run.completed"; result: unknown; usage?: unknown }
  | { type: "run.failed"; errorCode: string; message: string }
  | { type: "run.cancelled" };

export type WorkerHarnessTurnInput = {
  prompt: string;
  resumeSessionId?: string;
  requestedSessionId?: string;
  structuredOutputSchema?: unknown;
};

export type WorkerProviderHarness = {
  start(): Promise<void>;
  runTurn(input: WorkerHarnessTurnInput): AsyncIterable<WorkerNormalizedRunEvent>;
  stop(): Promise<void>;
};

export type WorkerHarnessSession = {
  readonly providerSessionId?: string | undefined;
  send(prompt: string): Promise<void>;
  events(): AsyncIterable<WorkerNormalizedRunEvent>;
  cancel?(): Promise<void>;
  close?(): Promise<void>;
};

export type WorkerProviderSessionHarness = WorkerProviderHarness & {
  openSession(input: {
    cwd: string;
    prompt: string;
    resumeSessionId?: string;
    requestedSessionId?: string;
    structuredOutputSchema?: unknown;
  }): Promise<WorkerHarnessSession>;
};

export function isWorkerProviderSessionHarness(
  harness: WorkerProviderHarness,
): harness is WorkerProviderSessionHarness {
  return typeof Reflect.get(harness, "openSession") === "function";
}

export type WorkerProviderHarnessDependencies = {
  cwd: string;
  model: string;
  environment: Record<string, string>;
  reportedVersions: Partial<Record<AgentProvider, string>>;
  deepSeekSpawn?: DeepSeekSpawn;
  claudeQuery?: ClaudeQuery;
  checklistMcp?: { url: string; headers: Record<string, string> };
  structuredOutputSchema?: unknown;
  /** The claim credential for the selected model endpoint. */
  apiKey?: string;
  signal?: AbortSignal;
};

export function createWorkerProviderHarness(
  provider: AgentProvider,
  dependencies: WorkerProviderHarnessDependencies,
): WorkerProviderHarness | null {
  if (provider === "codex") return null;
  if (provider === "deepseek") {
    return createDeepSeekWorkerHarness({
      cwd: dependencies.cwd,
      environment: {
        ...dependencies.environment,
        ...(dependencies.apiKey ? { DEEPSEEK_API_KEY: dependencies.apiKey } : {}),
      },
      reportedVersion: dependencies.reportedVersions.deepseek ?? "",
      ...(dependencies.checklistMcp ? { checklistMcp: dependencies.checklistMcp } : {}),
      spawn: dependencies.deepSeekSpawn ?? defaultDeepSeekSpawn,
      ...(dependencies.signal ? { signal: dependencies.signal } : {}),
    });
  }
  return createClaudeWorkerHarness({
    cwd: dependencies.cwd,
    model: dependencies.model,
    environment: {
      ...dependencies.environment,
      ...(dependencies.apiKey ? { ANTHROPIC_API_KEY: dependencies.apiKey } : {}),
    },
    query: dependencies.claudeQuery ?? claudeSdkQuery,
    ...(dependencies.checklistMcp ? { checklistMcp: dependencies.checklistMcp } : {}),
    ...(dependencies.structuredOutputSchema === undefined
      ? {}
      : { structuredOutputSchema: dependencies.structuredOutputSchema }),
    ...(dependencies.signal ? { signal: dependencies.signal } : {}),
  });
}

export type WorkerProviderHarnessFactory<T> = (
  provider: AgentProvider,
  dependencies: T,
) => WorkerProviderHarness;

/** A stable provider boundary for callers that only need a fail-closed error. */
export function unavailableProviderError(provider: AgentProvider): Error & { code: string } {
  return Object.assign(
    new Error(`Worker ${provider} harness is unavailable`),
    { code: "provider_unavailable", provider },
  );
}

/**
 * Selects only the credentials that belong to one provider. A project
 * environment can contain credentials for several systems, so passing all of
 * it to every harness would let one provider read another provider's secrets.
 */
export function providerHarnessEnvironment(
  provider: AgentProvider,
  input: {
    ambient: NodeJS.ProcessEnv;
    projectEnvironment?: Record<string, string>;
    apiKey?: string;
    stateDirectory: string;
  },
): Record<string, string> {
  const environment: Record<string, string> = {};
  const project = input.projectEnvironment ?? {};
  const copy = (key: string) => {
    const value = input.ambient[key] ?? project[key];
    if (value !== undefined && value.trim()) environment[key] = value;
  };
  for (const key of ["PATH", "LANG", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"]) copy(key);
  // Git is shared execution infrastructure. Preserve only the manager's
  // explicit trust/identity/askpass contract; never forward arbitrary GIT_*.
  for (const key of ["GIT_CONFIG_GLOBAL", "GIT_ASKPASS", "GIT_TERMINAL_PROMPT", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "HT_GIT_USERNAME", "HT_GIT_SECRET", "HT_GIT_TOKEN"]) {
    const value = project[key];
    if (value?.trim()) environment[key] = value;
  }
  if (provider === "deepseek") {
    copy("DSH_HOME");
    copy("DEEPSEEK_BASE_URL");
    copy("DEEPSEEK_API_KEY");
    environment.DSH_HOME ??= `${input.stateDirectory}/deepseek`;
    if (input.apiKey?.trim()) environment.DEEPSEEK_API_KEY = input.apiKey.trim();
  } else if (provider === "claude") {
    copy("CLAUDE_CONFIG_DIR");
    copy("ANTHROPIC_BASE_URL");
    copy("ANTHROPIC_API_KEY");
    copy("ANTHROPIC_AUTH_TOKEN");
    environment.CLAUDE_CONFIG_DIR ??= `${input.stateDirectory}/claude`;
    if (input.apiKey?.trim()) environment.ANTHROPIC_API_KEY = input.apiKey.trim();
  } else {
    copy("OPENAI_BASE_URL");
    copy("OPENAI_API_KEY");
    copy("OPENAI_ORGANIZATION");
    copy("OPENAI_PROJECT");
    if (input.apiKey?.trim()) environment.OPENAI_API_KEY = input.apiKey.trim();
  }
  return environment;
}
