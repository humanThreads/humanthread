import {
  gatewayAssignmentSchema,
  workerExecutionSnapshotSchema,
  type GatewayAssignment,
  type WorkerExecutionSnapshot,
} from "@humanthread/shared";
import { readFile } from "node:fs/promises";

export type { GatewayAssignment } from "@humanthread/shared";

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

export type GatewayExecutionReport =
  | {
      kind: "event";
      agentRunId: string;
      loopRunId: string;
      loopNodeRunId: string;
      loopNodeAttemptId: string;
      attemptNo: number;
      leaseGeneration: number;
      sequence: number;
      eventType: string;
      occurredAt: string;
      payloadSummary: unknown;
    }
  | {
      kind: "result";
      agentRunId: string;
      loopRunId: string;
      loopNodeRunId: string;
      loopNodeAttemptId: string;
      attemptNo: number;
      leaseGeneration: number;
      result: unknown;
    };

export type GatewayCompleteInput = GatewayHeartbeatInput & {
  outcome: "success" | "failure";
};

export type GatewayExecutionClaim = {
  gateway: GatewayAssignment;
  assignment: import("./worker-runtime").LinuxWorkerAssignment;
};

export type GatewayCredentialGrant = {
  name: string;
  value: string;
  version: number;
};

export type GatewayCredentialRequirement = {
  name: string;
  purpose: "database" | "git" | "license" | "mcp" | "other";
  version: number;
};

export interface GatewayWorkerClient {
  claim(): Promise<GatewayAssignment>;
  claimExecution(): Promise<GatewayExecutionClaim>;
  requestCredentials(requirements: readonly GatewayCredentialRequirement[]): Promise<GatewayCredentialGrant[]>;
  checkpoint(input: GatewayCheckpointInput): Promise<void>;
  heartbeat(input: GatewayHeartbeatInput): Promise<void>;
  complete(input: GatewayCompleteInput): Promise<void>;
  report(input: GatewayExecutionReport): Promise<void>;
}

export async function readGatewayWorkerSessionFile(path: string): Promise<{
  endpoint: string;
  token: string;
}> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    throw clientError("gateway_worker_session_invalid", "Gateway Worker session file is unreadable or invalid", {
      cause: error instanceof Error ? error.name : "unknown",
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw clientError("gateway_worker_session_invalid", "Gateway Worker session file is invalid");
  }
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "endpoint" && key !== "token")
    || typeof record.endpoint !== "string"
    || typeof record.token !== "string") {
    throw clientError("gateway_worker_session_invalid", "Gateway Worker session file is invalid");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(record.endpoint);
  } catch {
    throw clientError("gateway_worker_session_invalid", "Gateway Worker session file is invalid");
  }
  if ((endpoint.protocol !== "http:" && endpoint.protocol !== "https:")
    || endpoint.username
    || endpoint.password
    || endpoint.search
    || endpoint.hash
    || !/^htws_[A-Za-z0-9_-]{43}$/u.test(record.token)) {
    throw clientError("gateway_worker_session_invalid", "Gateway Worker session file is invalid");
  }
  return { endpoint: endpoint.toString().replace(/\/$/u, ""), token: record.token };
}

export function parseGatewayClaim(input: {
  assignment?: unknown;
  legacyExecutionSnapshot?: unknown;
}): {
  assignment?: GatewayAssignment;
  legacyExecutionSnapshot?: WorkerExecutionSnapshot;
} {
  return {
    ...(input.assignment === undefined
      ? {}
      : { assignment: parseOrThrow(gatewayAssignmentSchema, input.assignment, "gateway_assignment_invalid") }),
    ...(input.legacyExecutionSnapshot === undefined
      ? {}
      : {
          legacyExecutionSnapshot: parseOrThrow(
            workerExecutionSnapshotSchema,
            input.legacyExecutionSnapshot,
            "platform_execution_snapshot_invalid",
          ),
        }),
  };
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
      const code = response.status === 401 || response.status === 403
        ? "worker_pool_unauthorized"
        : "gateway_worker_request_failed";
      throw clientError(code, `Gateway Worker request failed with HTTP ${response.status}`, {
        status: response.status,
        payload,
      });
    }
    return payload;
  };

  return {
    async claim() {
      const payload = await request("/worker/claim");
      const response = record(payload);
      const candidate = response?.gateway ?? response?.assignment;
      const parsed = gatewayAssignmentSchema.safeParse(candidate);
      if (!parsed.success) throw clientError("gateway_assignment_invalid", "Gateway Worker assignment is invalid");
      return parsed.data;
    },
    async claimExecution() {
      const payload = await request("/worker/claim");
      const response = record(payload);
      const gateway = gatewayAssignmentSchema.safeParse(response?.gateway);
      if (!gateway.success) {
        throw clientError("gateway_assignment_invalid", "Gateway slot assignment is invalid");
      }
      const candidate = response?.assignment;
      const { parseGatewayWorkerAssignment } = await import("./worker-runtime");
      const parsed = parseGatewayWorkerAssignment(candidate);
      if (!parsed) throw clientError("gateway_execution_assignment_invalid", "Gateway execution assignment is invalid");
      return { gateway: gateway.data, assignment: parsed };
    },
    async requestCredentials(credentials) {
      const response = record(await request("/v1/credentials/request", { credentials }));
      if (!Array.isArray(response?.grants)) {
        throw clientError("gateway_credential_response_invalid", "Gateway credential response is invalid");
      }
      const grants = response.grants.map((candidate) => {
        const grant = record(candidate);
        return grant
          && typeof grant.name === "string"
          && typeof grant.value === "string"
          && Number.isInteger(grant.version)
          && Number(grant.version) > 0
          ? { name: grant.name, value: grant.value, version: Number(grant.version) }
          : null;
      });
      if (grants.some((grant) => grant === null)) {
        throw clientError("gateway_credential_response_invalid", "Gateway credential response is invalid");
      }
      return grants as GatewayCredentialGrant[];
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
    async report(report) {
      await request("/worker/reports", report);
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

function parseOrThrow<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown, code: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw clientError(code, "Gateway Worker payload is invalid");
  return parsed.data;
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
