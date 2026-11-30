import { z } from "zod";

/**
 * The execution harness a Worker runs. `codex` predates the other two, so it is
 * also the value every legacy record without an explicit provider resolves to.
 */
export const agentProviderSchema = z.enum(["codex", "deepseek", "claude"]);

export type AgentProvider = z.infer<typeof agentProviderSchema>;

export const DEFAULT_AGENT_PROVIDER: AgentProvider = "codex";

export function isAgentProvider(value: unknown): value is AgentProvider {
  return typeof value === "string" && agentProviderSchema.safeParse(value).success;
}

/**
 * Normalizes a provider that may come from a persisted record written before
 * the provider field existed. Unknown values fall back to `codex` because that
 * is the only harness every historical deployment could have executed.
 */
export function normalizeAgentProvider(value: unknown): AgentProvider {
  return isAgentProvider(value) ? value : DEFAULT_AGENT_PROVIDER;
}
