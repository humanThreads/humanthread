import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { z } from "zod";

import { routeCandidateSchema, type ModelRouteCandidate } from "./types";

const credentialUrlSchema = z.url().max(2_048).refine((value) => {
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:")
    && !url.username
    && !url.password
    && !url.search
    && !url.hash;
}, "Upstream URL must not contain credentials, query, or fragment");

const configRouteSchema = routeCandidateSchema.extend({
  upstreamBaseUrl: credentialUrlSchema,
});

const modelRelayConfigSchema = z.object({
  version: z.literal(1),
  routes: z.array(configRouteSchema).min(1).max(1_000),
}).strict();

export interface ModelRelayConfig {
  routes: readonly ModelRouteCandidate[];
}

export function parseModelRelayConfig(source: string): ModelRelayConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error("Model relay config is not valid JSON");
  }
  const result = modelRelayConfigSchema.safeParse(parsed);
  if (!result.success) throw new Error("Model relay config is invalid");
  return { routes: result.data.routes };
}

export async function readModelRelayConfig(path: string): Promise<ModelRelayConfig | null> {
  if (!isAbsolute(path)) throw new Error("Model relay config path must be absolute");
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    }
    throw new Error("Model relay config could not be read");
  }
  return parseModelRelayConfig(source);
}
