import { z } from "zod";

const assignmentId = z.string().regex(/^[a-f0-9]{32}$/u);
const assignment = z.object({
  version: z.literal(1),
  taskId: z.string().trim().min(1).max(191),
  slotId: assignmentId,
  taskShortId: z.string().regex(/^[A-Z][A-Z0-9]{1,31}\d+$/u),
  taskPath: z.string().regex(/^\/data\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\/[A-Z][A-Z0-9]{1,31}\d+$/u),
  modelEntry: z.url().refine((value) => {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !url.search && !url.hash;
  }),
  capabilities: z.array(z.string().regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/u)).max(128),
  checkpointRef: z.string().min(1).max(512).nullable().optional(),
}).strict().refine((value) => value.taskPath.endsWith(`/${value.taskShortId}`));

export type GatewayAssignment = z.infer<typeof assignment>;

export type GatewayCheckpointInput = {
  slotId: string;
  taskId: string;
  checkpointRef: string;
  checkpoint: unknown;
  fencingEpoch: number;
};

export type GatewayHeartbeatInput = {
  slotId: string;
  taskId: string;
  fencingEpoch: number;
};

export type GatewayCompleteInput = GatewayHeartbeatInput & {
  outcome: "success" | "failure";
};

export interface GatewayWorkerClient {
  claim(): Promise<GatewayAssignment>;
  checkpoint(input: GatewayCheckpointInput): Promise<void>;
  heartbeat(input: GatewayHeartbeatInput): Promise<void>;
  complete(input: GatewayCompleteInput): Promise<void>;
}

export function createGatewayWorkerClient(input: {
  endpoint: string;
  workerSessionToken: string;
  fetch?: typeof globalThis.fetch;
}): GatewayWorkerClient {
  const endpoint = new URL(input.endpoint);
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    throw clientError("invalid_gateway_endpoint", "Gateway Worker endpoint must use HTTP(S)");
  }
  if (!input.workerSessionToken.trim()) {
    throw clientError("worker_session_required", "Gateway Worker session token is required");
  }
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const request = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await fetchImpl(new URL(path, endpoint), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${input.workerSessionToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = await readPayload(response);
    if (!response.ok) {
      throw clientError("gateway_worker_request_failed", `Gateway Worker request failed with HTTP ${response.status}`, {
        status: response.status,
        payload,
      });
    }
    return payload;
  };

  return {
    async claim() {
      const payload = await request("/worker/claim");
      const candidate = record(payload)?.assignment;
      const parsed = assignment.safeParse(candidate);
      if (!parsed.success) throw clientError("gateway_assignment_invalid", "Gateway Worker assignment is invalid");
      return parsed.data;
    },
    async checkpoint(checkpoint) {
      await request("/worker/checkpoint", checkpoint);
    },
    async heartbeat(heartbeat) {
      await request("/worker/heartbeat", heartbeat);
    },
    async complete(completion) {
      await request("/worker/complete", completion);
    },
  };
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function clientError(
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): Error & { code: string } {
  return Object.assign(new Error(message), { code, ...details });
}
