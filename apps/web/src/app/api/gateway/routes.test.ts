import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/local-gateway/request", () => ({
  handleSignedGatewayRequest: vi.fn().mockResolvedValue(Response.json({ ok: true })),
}));
vi.mock("@/lib/local-gateway/query-handler", () => ({
  handleSignedGatewayQuery: vi.fn().mockResolvedValue(Response.json({ ok: true })),
}));

describe("local gateway App Router endpoints", () => {
  beforeEach(() => vi.clearAllMocks());

  it("wires every signed write route to the shared original-request handler", async () => {
    const [{ POST: heartbeat }, { POST: events }, { POST: usage }, { POST: inventory }, { POST: lifecycle }] = await Promise.all([
      import("./heartbeat/route"),
      import("./events/route"),
      import("./usage/route"),
      import("./inventory/route"),
      import("./task-intent-lifecycle/route"),
    ]);
    const { handleSignedGatewayRequest } = await import("@/lib/local-gateway/request");
    const requests = Array.from({ length: 5 }, (_, index) =>
      new Request(`https://platform.example/api/gateway/write-${index}`, { method: "POST" }));

    await heartbeat(requests[0]!);
    expect(handleSignedGatewayRequest).toHaveBeenLastCalledWith(requests[0]);
    await events(requests[1]!);
    expect(handleSignedGatewayRequest).toHaveBeenLastCalledWith(requests[1]);
    await usage(requests[2]!);
    expect(handleSignedGatewayRequest).toHaveBeenLastCalledWith(requests[2]);
    await inventory(requests[3]!);
    expect(handleSignedGatewayRequest).toHaveBeenLastCalledWith(requests[3]);
    await lifecycle(requests[4]!);
    expect(handleSignedGatewayRequest).toHaveBeenLastCalledWith(requests[4]);

    expect(handleSignedGatewayRequest).toHaveBeenCalledTimes(5);
  });

  it("wires signed GET reads to the shared query handler", async () => {
    const [{ GET: taskIntents }, { GET: approvals }, { GET: projectBindings }, { GET: workerImages }, { GET: modelSites }, { GET: executionAssignments }] = await Promise.all([
      import("./task-intents/route"),
      import("./approvals/route"),
      import("./project-bindings/route"),
      import("./worker-images/route"),
      import("./model-sites/route"),
      import("./execution-assignments/route"),
    ]);
    const { handleSignedGatewayQuery } = await import("@/lib/local-gateway/query-handler");
    const requests = [
      new Request("https://platform.example/api/gateway/task-intents?companyId=company_a"),
      new Request("https://platform.example/api/gateway/approvals?companyId=company_a"),
      new Request("https://platform.example/api/gateway/project-bindings?companyId=company_a"),
      new Request("https://platform.example/api/gateway/worker-images?companyId=company_a"),
      new Request("https://platform.example/api/gateway/model-sites?companyId=company_a"),
      new Request("https://platform.example/api/gateway/execution-assignments?companyId=company_a&taskId=task_1"),
    ];

    await taskIntents(requests[0]!);
    expect(handleSignedGatewayQuery).toHaveBeenLastCalledWith(requests[0]);
    await approvals(requests[1]!);
    expect(handleSignedGatewayQuery).toHaveBeenLastCalledWith(requests[1]);
    await projectBindings(requests[2]!);
    expect(handleSignedGatewayQuery).toHaveBeenLastCalledWith(requests[2]);
    await workerImages(requests[3]!);
    expect(handleSignedGatewayQuery).toHaveBeenLastCalledWith(requests[3]);
    await modelSites(requests[4]!);
    expect(handleSignedGatewayQuery).toHaveBeenLastCalledWith(requests[4]);
    await executionAssignments(requests[5]!);
    expect(handleSignedGatewayQuery).toHaveBeenLastCalledWith(requests[5]);

    expect(handleSignedGatewayQuery).toHaveBeenCalledTimes(6);
  });
});
