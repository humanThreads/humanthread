import type {
  GatewayAssignment,
  GatewayExecutionClaim,
  GatewayCredentialGrant,
  GatewayCredentialRequirement,
  GatewayWorkerClient,
} from "./gateway-client";
import type {
  LinuxWorkerAssignment,
  WorkerApi,
  WorkerLifecycleEvent,
  WorkerResult,
  WorkerSession,
} from "./worker-runtime";

export function createWorkerGatewayApi(input: {
  client: GatewayWorkerClient;
  workerSessionToken: string;
}): WorkerApi {
  const executions = new Map<string, GatewayAssignment>();
  const session: WorkerSession = {
    poolId: "gateway",
    sessionToken: input.workerSessionToken,
  };
  const bindingFor = (assignment: Pick<LinuxWorkerAssignment, "agentRunId">): GatewayAssignment => {
    const gateway = executions.get(assignment.agentRunId);
    if (!gateway) throw gatewayApiError("gateway_assignment_missing", "Gateway task binding is unavailable");
    return gateway;
  };
  const mutation = (assignment: Pick<LinuxWorkerAssignment, "agentRunId" | "leaseGeneration">) => {
    const gateway = bindingFor(assignment);
    return {
      gateway,
      body: {
        taskId: gateway.taskId,
        slotId: gateway.slotId,
        fencingEpoch: assignment.leaseGeneration,
      },
    };
  };

  return {
    async register() {
      return { ...session };
    },
    async claim(_session) {
      const claimed: GatewayExecutionClaim = await input.client.claimExecution();
      executions.set(claimed.assignment.agentRunId, claimed.gateway);
      return { assignment: claimed.assignment };
    },
    async requestCredentials(_session, requirements) {
      const grants = await input.client.requestCredentials(requirements);
      validateGrants(requirements, grants);
      return grants;
    },
    async heartbeat(_session, assignment) {
      await input.client.heartbeat(mutation(assignment).body);
    },
    async reportEvent(_session, event: WorkerLifecycleEvent) {
      mutation({ agentRunId: event.agentRunId, leaseGeneration: event.leaseGeneration });
      await input.client.report({ ...event, kind: "event" });
    },
    async reportResult(_session, result: WorkerResult) {
      mutation({ agentRunId: result.agentRunId, leaseGeneration: result.leaseGeneration });
      await input.client.report({ ...result, kind: "result" });
      executions.delete(result.agentRunId);
    },
    isSessionActive: async () => true,
    async liveSessionExecutionTicket() {
      throw gatewayApiError("gateway_live_session_ticket_unavailable", "Gateway live-session tickets are not configured");
    },
  };
}

function validateGrants(
  requirements: readonly GatewayCredentialRequirement[],
  grants: readonly GatewayCredentialGrant[],
): void {
  const expected = new Set(requirements.map(({ name, version }) => `${name}\0${version}`));
  const actual = new Map(grants.map((grant) => [grant.name, grant]));
  if (actual.size !== grants.length
    || grants.some((grant) => !expected.has(`${grant.name}\0${grant.version}`))
    || requirements.some(({ name, version }) => actual.get(name)?.version !== version)) {
    throw gatewayApiError("gateway_credential_response_invalid", "Gateway credential response is incomplete");
  }
}

function gatewayApiError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
