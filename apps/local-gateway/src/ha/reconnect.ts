/**
 * 切主后的 Worker 端点重连（设计文档 §U8：Worker 多端点重连，任务不重启）。
 *
 * 只重建网络连接：Worker 槽位、任务会话、`/data` 路径和 checker 状态全部保持，
 * 因此本模块显式返回 `sessionsRestarted: 0`，不接受会话重启回调。
 */
import { gatewayHaError } from "./shared-state";

/** 文档化的指数退避序列；第 n 次失败后等待 backoffMs[n-1]，最多尝试 len+1 次。 */
export const DEFAULT_RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

export interface GatewayWorkerEndpoint {
  readonly id: string;
  readonly url: string;
}

export interface WorkerLeaderHint {
  readonly nodeId?: string | null;
  readonly endpointUrl?: string | null;
}

export interface WorkerEndpointConnection {
  readonly endpoint: GatewayWorkerEndpoint;
  readonly attempts: number;
}

export interface ReconnectWorkerEndpointsInput {
  readonly endpoints: readonly GatewayWorkerEndpoint[];
  readonly backoffMs?: readonly number[];
  readonly currentLeaderHint?: WorkerLeaderHint | null;
  /** 任务会话只读快照：重连不得修改它，返回时原样带回。 */
  readonly sessions?: readonly unknown[] | undefined;
  connect(input: { endpoint: GatewayWorkerEndpoint; attempt: number; leaderHint: WorkerLeaderHint | null }): Promise<void>;
  wait?(ms: number): Promise<void>;
}

export interface ReconnectWorkerEndpointsResult {
  readonly sessionsRestarted: 0;
  readonly sessions: readonly unknown[] | undefined;
  readonly connected: readonly WorkerEndpointConnection[];
  readonly failed: readonly WorkerEndpointConnection[];
}

export async function reconnectWorkerEndpoints(
  input: ReconnectWorkerEndpointsInput,
): Promise<ReconnectWorkerEndpointsResult> {
  if (!Array.isArray(input.endpoints) || input.endpoints.length === 0) {
    throw gatewayHaError("gateway_state_invalid", "Worker 端点列表不能为空");
  }
  const backoff = resolveBackoff(input.backoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS);
  const endpointKeys = new Set<string>();
  for (const endpoint of input.endpoints) {
    if (typeof endpoint?.id !== "string" || endpoint.id.trim() === ""
      || typeof endpoint.url !== "string" || endpoint.url.trim() === "") {
      throw gatewayHaError("gateway_state_invalid", "Worker 端点必须包含非空 id 与 url");
    }
    if (endpointKeys.has(endpoint.id)) {
      throw gatewayHaError("gateway_state_invalid", "Worker 端点 id 不得重复");
    }
    endpointKeys.add(endpoint.id);
  }
  const wait = input.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const leaderHint = normalizeLeaderHint(input.currentLeaderHint ?? null);
  const ordered = orderEndpoints(input.endpoints, leaderHint);

  const connected: WorkerEndpointConnection[] = [];
  const failed: WorkerEndpointConnection[] = [];
  for (const endpoint of ordered) {
    let attempt = 0;
    let ok = false;
    while (attempt < backoff.length + 1) {
      attempt += 1;
      try {
        await input.connect({ endpoint, attempt, leaderHint });
        ok = true;
        break;
      } catch {
        if (attempt < backoff.length + 1) await wait(backoff[attempt - 1] ?? backoff.at(-1) ?? 1_000);
      }
    }
    const connection = { endpoint, attempts: attempt };
    if (ok) connected.push(connection);
    else failed.push(connection);
  }
  return {
    sessionsRestarted: 0,
    sessions: input.sessions,
    connected,
    failed,
  };
}

interface NormalizedLeaderHint {
  nodeId: string | null;
  endpointUrl: string | null;
}

function orderEndpoints(
  endpoints: readonly GatewayWorkerEndpoint[],
  leaderHint: NormalizedLeaderHint | null,
): readonly GatewayWorkerEndpoint[] {
  if (!leaderHint) return endpoints;
  const hinted = endpoints.filter((endpoint) => (
    (leaderHint.endpointUrl !== null && endpoint.url === leaderHint.endpointUrl)
    || (leaderHint.nodeId !== null && endpoint.id.toLowerCase().includes(leaderHint.nodeId.toLowerCase()))
  ));
  if (hinted.length === 0) return endpoints;
  const hintedIds = new Set(hinted.map((endpoint) => endpoint.id));
  return [...hinted, ...endpoints.filter((endpoint) => !hintedIds.has(endpoint.id))];
}

function normalizeLeaderHint(hint: WorkerLeaderHint | null): NormalizedLeaderHint | null {
  if (!hint) return null;
  const nodeId = typeof hint.nodeId === "string" && hint.nodeId.trim() !== "" ? hint.nodeId.trim() : null;
  const endpointUrl = typeof hint.endpointUrl === "string" && hint.endpointUrl.trim() !== ""
    ? hint.endpointUrl.trim()
    : null;
  if (nodeId === null && endpointUrl === null) return null;
  return { nodeId, endpointUrl };
}

function resolveBackoff(value: readonly number[]): readonly number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    throw gatewayHaError("gateway_state_invalid", "重连退避序列必须为 1-8 个非空毫秒值");
  }
  for (const delay of value) {
    if (!Number.isSafeInteger(delay) || delay < 1 || delay > 600_000) {
      throw gatewayHaError("gateway_state_invalid", "重连退避值必须是 1-600000 毫秒的整数");
    }
  }
  return value;
}
