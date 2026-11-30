// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GatewaySettings } from "./gateway-settings";

const DIGEST = `sha256:${"a".repeat(64)}`;
const IMAGE = `registry.internal/humanthread/local-gateway@${DIGEST}`;
const WORKER_DIGEST = `sha256:${"c".repeat(64)}`;
const WORKER_IMAGE = `registry.internal/humanthread/linux-worker@${WORKER_DIGEST}`;
const GROUP_ID = "b".repeat(32);

function releaseResponse() {
  return Response.json({ config: {
    imageReference: IMAGE,
    imageDigest: DIGEST,
    workerImageReference: WORKER_IMAGE,
    workerImageDigest: WORKER_DIGEST,
  } });
}

function groupsResponse(groups: unknown[] = []) {
  return Response.json({ groups });
}

function managedGroup() {
  return {
    id: GROUP_ID,
    displayName: "上海测试网关",
    status: "ready",
    endpointHints: ["https://gateway.internal"],
    configVersion: 2,
    createdAt: "2026-10-29T00:00:00.000Z",
    updatedAt: "2026-10-29T00:01:00.000Z",
    nodes: [{
      id: "d".repeat(32),
      deviceId: "gateway-installation-a",
      fingerprint: `sha256:${"1".repeat(64)}`,
      endpoint: "https://gateway.internal",
      role: "leader",
      epoch: 1,
      status: "online",
      lastSeenAt: "2026-10-29T00:01:00.000Z",
    }],
  };
}

function newInstallCommand(path: string, extraArguments = ""): string {
  return `printf '请粘贴一次性绑定码: '; read -rs HT_BINDING_TOKEN; echo; ht_installer="$(mktemp)"; chmod 600 "$ht_installer"; curl -fsSL 'https://www.humanthread.cn${path}' -o "$ht_installer" && printf '%s\\n' "$HT_BINDING_TOKEN" | bash "$ht_installer" --binding-token-stdin ${extraArguments}; ht_status=$?; rm -f "$ht_installer"; test "$ht_status" -eq 0`;
}

function issuedResponse(roleHint: "leader" | "standby" = "leader") {
  return Response.json({
    group: managedGroup(),
    binding: { id: "c".repeat(32), roleHint, expiresAt: "2026-10-29T00:30:00.000Z" },
    bindingToken: "htgw_fixture-reissued-reference",
    installCommand: newInstallCommand("/api/local-gateway/install/linux", "--installation-id 'gateway-cccccccccccccccccccccccc' --role 'standby'"),
  });
}

describe("GatewaySettings", () => {
  beforeEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("creates a binding from the page and shows a one-time install command", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse())
      .mockResolvedValueOnce(Response.json({
        group: {
          id: GROUP_ID,
          displayName: "上海主网关",
          status: "standby",
          endpointHints: [],
          configVersion: 1,
          createdAt: "2026-10-29T00:00:00.000Z",
          updatedAt: "2026-10-29T00:00:00.000Z",
          nodes: [],
        },
        binding: { id: "c".repeat(32), roleHint: "leader", expiresAt: "2026-10-29T00:30:00.000Z" },
        bindingToken: "htgw_fixture-one-time-reference",
        installCommand: newInstallCommand(
          "/api/local-gateway/install/linux",
          `--installation-id 'gateway-${"c".repeat(24)}' --role 'leader' --image-reference '${IMAGE}' --worker-image-reference '${WORKER_IMAGE}'`,
        ),
      }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.type(await screen.findByLabelText("网关组名称"), "上海主网关");
    await user.click(screen.getByRole("button", { name: "创建安装命令" }));

    expect(await screen.findByText(/本次显示后无法再次查看/u)).toBeTruthy();
    const command = screen.getByLabelText("Linux 网关安装命令") as HTMLTextAreaElement;
    expect(command.value).toContain("printf '请粘贴一次性绑定码: '; read -rs HT_BINDING_TOKEN");
    expect(command.value).toContain("--binding-token-stdin");
    expect(command.value).not.toContain("htgw_fixture-one-time-reference");
    expect(command.value).not.toContain("--binding-token-ref");
    expect(command.value).toContain(`--installation-id 'gateway-${"c".repeat(24)}'`);
    expect(command.value).toContain("--role 'leader'");
    expect(command.value).toContain(`--image-reference '${IMAGE}'`);
    expect(command.value).toContain(`--worker-image-reference '${WORKER_IMAGE}'`);
    expect(screen.getByText(/命令不含一次性绑定码/u)).toBeTruthy();
    expect(screen.getByText(/绑定码只经标准输入/u)).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制安装命令" })).toBeTruthy();
    const oneTimeToken = screen.getByLabelText("一次性绑定码") as HTMLInputElement;
    expect(oneTimeToken.value).toBe("htgw_fixture-one-time-reference");
    expect(screen.getByRole("button", { name: "复制绑定码" })).toBeTruthy();
  });

  it("creates a Kubernetes binding and displays the matching one-time command", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse())
      .mockResolvedValueOnce(Response.json({
        group: {
          id: GROUP_ID,
          displayName: "上海 K8s 网关",
          status: "standby",
          endpointHints: [],
          configVersion: 1,
          createdAt: "2026-10-29T00:00:00.000Z",
          updatedAt: "2026-10-29T00:00:00.000Z",
          nodes: [],
        },
        binding: { id: "c".repeat(32), roleHint: "leader", expiresAt: "2026-10-29T00:30:00.000Z" },
        bindingToken: "htgw_fixture-k8s-reference",
        installCommand: newInstallCommand("/api/local-gateway/install/kubernetes", "--namespace 'humanthread-etl'"),
        deploymentMethod: "kubernetes",
      }, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.type(await screen.findByLabelText("网关组名称"), "上海 K8s 网关");
    await user.selectOptions(screen.getByLabelText("部署方式"), "kubernetes");
    await user.clear(screen.getByLabelText("Kubernetes namespace"));
    await user.type(screen.getByLabelText("Kubernetes namespace"), "humanthread-etl");
    await user.click(screen.getByRole("button", { name: "创建安装命令" }));

    const command = await screen.findByLabelText("Kubernetes 网关安装命令") as HTMLTextAreaElement;
    expect(command.value).toContain("/api/local-gateway/install/kubernetes");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/companies/company_1/gateway-groups",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          displayName: "上海 K8s 网关",
          roleHint: "leader",
          deploymentMethod: "kubernetes",
          kubernetesNamespace: "humanthread-etl",
          exposure: { proxyEnabled: true, ingressEnabled: false, directEnabled: false },
        }),
      }),
    );
  });

  it("only shows the Kubernetes namespace control for Kubernetes installs", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse());
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await screen.findByLabelText("部署方式");
    expect(screen.queryByLabelText("Kubernetes namespace")).toBeNull();
    await user.selectOptions(screen.getByLabelText("部署方式"), "kubernetes");
    expect((screen.getByLabelText("Kubernetes namespace") as HTMLInputElement).value)
      .toBe("humanthread-gateway");
  });

  it("polls the gateway list and changes the pending group to online", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse())
      .mockResolvedValueOnce(Response.json({
        group: {
          id: GROUP_ID,
          displayName: "上海主网关",
          status: "standby",
          endpointHints: [],
          configVersion: 1,
          createdAt: "2026-10-29T00:00:00.000Z",
          updatedAt: "2026-10-29T00:00:00.000Z",
          nodes: [],
        },
        binding: { id: "c".repeat(32), roleHint: "leader", expiresAt: "2026-10-29T00:30:00.000Z" },
        bindingToken: "htgw_fixture-one-time-reference",
        installCommand: newInstallCommand(
          "/api/local-gateway/install/linux",
          `--installation-id 'gateway-${"c".repeat(24)}' --role 'leader' --image-reference '${IMAGE}' --worker-image-reference '${WORKER_IMAGE}'`,
        ),
      }, { status: 201 }))
      .mockResolvedValueOnce(groupsResponse([{
        id: GROUP_ID,
        displayName: "上海主网关",
        status: "ready",
        endpointHints: ["https://gateway.internal"],
        configVersion: 1,
        createdAt: "2026-10-29T00:00:00.000Z",
        updatedAt: "2026-10-29T00:01:00.000Z",
        nodes: [{
          id: "d".repeat(32),
          deviceId: "gateway-installation-a",
          fingerprint: `sha256:${"1".repeat(64)}`,
          endpoint: "https://gateway.internal",
          role: "leader",
          epoch: 1,
          status: "online",
          lastSeenAt: "2026-10-29T00:01:00.000Z",
        }],
      }]));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" pollIntervalMs={10} />);

    await screen.findByLabelText("网关组名称");
    await user.type(screen.getByLabelText("网关组名称"), "上海主网关");
    await user.click(screen.getByRole("button", { name: "创建安装命令" }));
    await screen.findByText(/本次显示后无法再次查看/u);

    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(await screen.findByText("节点在线")).toBeTruthy();
    expect(screen.getByText("gateway-installation-a")).toBeTruthy();
  });

  it("renders an expired persisted online node as offline from server-derived state", async () => {
    const expired = managedGroup();
    expired.status = "degraded";
    expired.nodes[0]!.status = "offline";
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse([expired]));
    vi.stubGlobal("fetch", fetch);

    render(<GatewaySettings companyId="company_1" />);

    expect(await screen.findByText("节点离线")).toBeTruthy();
    expect(screen.getByText(/最近心跳 2026\/10\/29 08:01:00（北京时间）/u)).toBeTruthy();
    expect(screen.queryByText("节点在线")).toBeNull();
  });

  it("explains when no immutable gateway release has been published", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        errorCode: "gateway_release_not_published",
        message: "尚未发布可安装的网关镜像",
      }, { status: 503 }))
      .mockResolvedValueOnce(groupsResponse());
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    expect((await screen.findByRole("alert")).textContent).toContain("尚未发布可安装的网关镜像");
    expect((screen.getByRole("button", { name: "创建安装命令" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("镜像未发布").closest("[data-gateway-release-state]")?.getAttribute("data-state")).toBe("unpublished");
  });

  it("surfaces a release race from the server without rendering a stale command", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse())
      .mockResolvedValueOnce(Response.json({
        errorCode: "gateway_release_not_published",
        message: "尚未发布可安装的网关镜像",
      }, { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.type(await screen.findByLabelText("网关组名称"), "上海主网关");
    await user.click(screen.getByRole("button", { name: "创建安装命令" }));

    expect((await screen.findByRole("alert")).textContent).toContain("尚未发布");
    expect(screen.queryByLabelText("Linux 网关安装命令")).toBeNull();
    expect(document.querySelector("[data-gateway-release-state]")?.getAttribute("data-state")).toBe("unpublished");
  });

  it("renames an existing gateway from its maintenance controls", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse([managedGroup()]))
      .mockResolvedValueOnce(Response.json({
        group: { ...managedGroup(), displayName: "上海生产网关", configVersion: 3 },
      }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.click(await screen.findByRole("button", { name: "重命名上海测试网关" }));
    const input = screen.getByLabelText("新的网关组名称");
    await user.clear(input);
    await user.type(input, "上海生产网关");
    await user.click(screen.getByRole("button", { name: "保存网关组名称" }));

    expect(await screen.findByText("上海生产网关")).toBeTruthy();
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/companies/company_1/gateway-groups",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ action: "rename", id: GROUP_ID, displayName: "上海生产网关" }),
      }),
    );
  });

  it("reissues a one-time install command for an existing gateway", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse([managedGroup()]))
      .mockResolvedValueOnce(issuedResponse("standby"));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.selectOptions(await screen.findByLabelText("新节点角色"), "standby");
    await user.click(screen.getByRole("button", { name: "生成新安装命令上海测试网关" }));

    const command = await screen.findByLabelText("Linux 网关安装命令") as HTMLTextAreaElement;
    expect(command.value).toContain("--binding-token-stdin");
    expect(command.value).not.toContain("htgw_fixture-reissued-reference");
    expect((screen.getByLabelText("一次性绑定码") as HTMLInputElement).value)
      .toBe("htgw_fixture-reissued-reference");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/companies/company_1/gateway-groups",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ action: "reissue", id: GROUP_ID, roleHint: "standby", deploymentMethod: "linux" }),
      }),
    );
  });

  it("reissues a Kubernetes command with the selected deployment method", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse([managedGroup()]))
      .mockResolvedValueOnce(Response.json({
        group: managedGroup(),
        binding: { id: "c".repeat(32), roleHint: "leader", expiresAt: "2026-10-29T00:30:00.000Z" },
        bindingToken: "htgw_fixture-k8s-reissued-reference",
        deploymentMethod: "kubernetes",
        installCommand: newInstallCommand("/api/local-gateway/install/kubernetes", "--namespace 'humanthread-gateway'"),
      }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.selectOptions(await screen.findByLabelText("新节点部署方式"), "kubernetes");
    await user.click(screen.getByRole("button", { name: "生成新安装命令上海测试网关" }));

    const command = await screen.findByLabelText("Kubernetes 网关安装命令") as HTMLTextAreaElement;
    expect(command.value).toContain("/api/local-gateway/install/kubernetes");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/companies/company_1/gateway-groups",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          action: "reissue",
          id: GROUP_ID,
          roleHint: "leader",
          deploymentMethod: "kubernetes",
          kubernetesNamespace: "humanthread-gateway",
        }),
      }),
    );
  });

  it("opens the existing gateway through the authenticated platform launch endpoint", async () => {
    const group = {
      ...managedGroup(),
      endpointHints: ["https://gateway.internal"],
      nodes: [{
        ...managedGroup().nodes[0],
        endpoint: "http://127.0.0.1:43180",
      }],
    };
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse([group]));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    const link = await screen.findByRole("link", { name: "打开网关" });
    expect(link.getAttribute("href"))
      .toBe(`/api/companies/company_1/gateway-groups/launch?groupId=${GROUP_ID}`);
    expect(screen.getByText(/浏览器入口未上报/u)).toBeTruthy();
    expect(screen.queryByText(/127\.0\.0\.1:43180/u)).toBeNull();
    expect(screen.queryByText("入口未上报")).toBeNull();
  });

  it("revokes a registered node from the gateway node row", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse([managedGroup()]))
      .mockResolvedValueOnce(Response.json({
        node: {
          nodeId: "d".repeat(32),
          gatewayGroupId: GROUP_ID,
          status: "revoked",
          revokedAt: "2026-10-29T00:02:00.000Z",
        },
      }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.click(await screen.findByRole("button", { name: "撤销节点gateway-installation-a" }));

    expect(await screen.findByText("已撤销")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "撤销节点gateway-installation-a" })).toBeNull();
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/companies/company_1/gateway-groups",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ action: "revoke_node", id: GROUP_ID, nodeId: "d".repeat(32) }),
      }),
    );
  });

  it("requires the exact gateway name before deleting it", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse([managedGroup()]))
      .mockResolvedValueOnce(Response.json({
        deleted: true,
        disposition: "purged",
        gatewayGroupId: GROUP_ID,
      }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.click(await screen.findByRole("button", { name: "删除网关组上海测试网关" }));
    const confirm = screen.getByRole("button", { name: "确认删除网关组" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await user.type(screen.getByLabelText("输入网关组名称确认"), "上海测试网关");
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);

    expect(await screen.findByText(/还没有执行网关/u)).toBeTruthy();
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/companies/company_1/gateway-groups",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ id: GROUP_ID, confirmName: "上海测试网关" }),
      }),
    );
  });

  it("archives a gateway with task history and removes it from active management", async () => {
    const user = userEvent.setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(releaseResponse())
      .mockResolvedValueOnce(groupsResponse([managedGroup()]))
      .mockResolvedValueOnce(Response.json({
        deleted: true,
        disposition: "archived",
        gatewayGroupId: GROUP_ID,
      }));
    vi.stubGlobal("fetch", fetch);
    render(<GatewaySettings companyId="company_1" />);

    await user.click(await screen.findByRole("button", { name: "删除网关组上海测试网关" }));
    await user.type(screen.getByLabelText("输入网关组名称确认"), "上海测试网关");
    await user.click(screen.getByRole("button", { name: "确认删除网关组" }));

    expect(await screen.findByText(/还没有执行网关/u)).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "删除网关组" })).toBeNull();
  });
});
