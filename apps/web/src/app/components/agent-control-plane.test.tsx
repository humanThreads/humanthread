import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentControlPlane } from "./agent-control-plane";

describe("AgentControlPlane", () => {
  it("renders profiles and workers without the retired approval box", () => {
    const html = renderToStaticMarkup(<AgentControlPlane profiles={[{ id: "p1", spaceId: "space_1", name: "Codex", provider: "codex", status: "active", model: null }]} workers={[{ id: "w1", name: "Mac", runtimeType: "local_agent", agentVersion: "Agent v0.1.2 · e16bff4c", status: "offline", activeRunCount: 0, maxConcurrentRuns: 1, lastHeartbeatAt: null }, { id: "w2", name: "Old Mac", runtimeType: "local_agent", agentVersion: null, status: "offline", activeRunCount: 0, maxConcurrentRuns: 1, lastHeartbeatAt: null }]} approvals={[{ id: "a1", type: "merge", status: "pending", taskTitle: "Integrate", action: "merge", scope: "main", policyReason: "主分支合并需要审批", createdAt: new Date("2026-07-21T00:00:00.000Z") }]} />);
    expect(html).toContain("Profiles");
    expect(html).toContain("Workers");
    expect(html).not.toContain("执行尝试");
    expect(html).not.toContain("Loop Monitor");
    // 审批箱已下线：历史审批全部绑定已退役的旧 Loop。
    expect(html).not.toContain("审批箱");
    expect(html).not.toContain("主分支合并需要审批");
    expect(html).toContain("离线");
    expect(html).toContain("Agent v0.1.2 · e16bff4c");
    expect(html).toContain("版本未知");
  });

  it("shows only the task group and live replica count for Kubernetes Worker pools", () => {
    const html = renderToStaticMarkup(<AgentControlPlane
      profiles={[]}
      workers={[]}
      workerPools={[{
        id: "a".repeat(32),
        displayName: "ht-agnet",
        health: "idle",
        currentRuns: 0,
        capacity: 2,
        runtime: "kubernetes",
        taskGroupName: "ht-agnet",
        aliveInstanceCount: 2,
        instances: [],
      }]}
      approvals={[]}
    />);

    expect(html).toContain("Kubernetes 任务组 ht-agnet");
    expect(html).toContain("存活实例 2");
    expect(html).not.toContain("ht-agnet-7b9c5d6f8-abcde");
  });

  it("shows Agent Profile management only for the selected manageable Space", () => {
    const html = renderToStaticMarkup(<AgentControlPlane
      profiles={[{ id: "p1", spaceId: "space_1", name: "Gelsang Codex", provider: "codex", status: "active", model: null }]}
      workers={[]}
      approvals={[]}
      canManageProfiles
      selectedSpaceId="space_1"
    />);

    expect(html).toContain("新建 Profile");
    expect(html).toContain("停用 Gelsang Codex");
  });

  it("hides Agent Profile management when no concrete Space is selected", () => {
    const html = renderToStaticMarkup(<AgentControlPlane
      profiles={[{ id: "p1", spaceId: "space_1", name: "Gelsang Codex", provider: "codex", status: "active", model: null }]}
      workers={[]}
      approvals={[]}
      canManageProfiles
      selectedSpaceId={null}
    />);

    expect(html).not.toContain("新建 Profile");
    expect(html).not.toContain("停用 Gelsang Codex");
  });
});
