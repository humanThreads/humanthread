import { pathToFileURL } from "node:url";

const PROVIDERS = ["deepseek", "claude"];

function credentialFor(provider, environment) {
  return provider === "deepseek"
    ? environment.DEEPSEEK_API_KEY?.trim()
    : environment.ANTHROPIC_API_KEY?.trim() || environment.ANTHROPIC_AUTH_TOKEN?.trim();
}

export function providerHarnessSmokeReport(input) {
  return {
    status: "blocked",
    providers: input.requested.map((provider) => ({
      provider,
      status: credentialFor(provider, input.environment) ? "ready" : "blocked",
      ...(credentialFor(provider, input.environment) ? {} : { reason: "credentials_missing" }),
    })),
  };
}

export function redactSmokeReport(value) {
  if (Array.isArray(value)) return value.map(redactSmokeReport);
  if (!value || typeof value !== "object") {
    return typeof value === "string"
      ? value
          .replace(/\b(?:sk|ak|key|token)[-_][A-Za-z0-9._-]+/giu, "[REDACTED]")
          .replace(/\bhttps?:\/\/[^\s/@:]+:[^\s/@]+@[^\s]+/giu, "[REDACTED]")
      : value;
  }
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/api.?key|token|password|secret/iu.test(key))
    .map(([key, entry]) => [key, redactSmokeReport(entry)]));
}

async function runLiveSmoke(provider, environment) {
  const module = await import(pathToFileURL(
    new URL("../packages/cli-wrapper/dist/worker/provider-harness.js", import.meta.url).pathname,
  ).href);
  const harness = module.createWorkerProviderHarness(provider, {
    cwd: process.cwd(),
    model: provider === "deepseek" ? "deepseek-chat" : "claude-sonnet-4-5",
    environment,
    reportedVersions: {
      deepseek: environment.HT_DEEPSEEK_HARNESS_VERSION?.trim() || "0.2.1-rc.2",
      claude: environment.HT_CLAUDE_AGENT_SDK_VERSION?.trim() || "0.3.216",
    },
  });
  if (!harness) return { provider, status: "failed", reason: "provider_unavailable" };
  await harness.start();
  try {
    for await (const event of harness.runTurn({ prompt: "Reply with the single word ok." })) {
      if (event.type === "run.completed") return { provider, status: "ok" };
      if (event.type === "run.failed") return { provider, status: "failed", reason: event.errorCode };
      if (event.type === "run.cancelled") return { provider, status: "blocked", reason: "provider_cancelled" };
    }
    return { provider, status: "failed", reason: "provider_no_terminal_event" };
  } finally {
    await harness.stop().catch(() => undefined);
  }
}

async function main() {
  const live = process.argv.includes("--live");
  const environment = process.env;
  const report = providerHarnessSmokeReport({ environment, requested: PROVIDERS });
  if (live) {
    report.providers = await Promise.all(report.providers.map(async (entry) => (
      entry.status === "blocked" ? entry : runLiveSmoke(entry.provider, environment)
    )));
    report.status = report.providers.every((entry) => entry.status === "ok")
      ? "ok"
      : report.providers.some((entry) => entry.status === "blocked") ? "blocked" : "failed";
  }
  process.stdout.write(`${JSON.stringify(redactSmokeReport(report))}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
