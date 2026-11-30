// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { GatewayMigrationPanel } from "./gateway-migration-panel";

const manifest = {
  projectId: "project-1",
  haGroupId: "ha-1",
  bindingVersion: 2,
  gatewayId: "gateway-1",
  gatewayOnline: true,
  entries: [
    {
      kind: "environment_credential",
      sourceRef: "secret:git",
      platformRef: "secret:git",
      name: "git-token",
      provider: null,
      model: null,
      purpose: "git",
      version: 3,
      scopeRef: "abc123",
      status: "pending",
      blockedReason: null,
    },
  ],
  blockers: [],
  counts: { modelSites: 1, routes: 1, environmentCredentials: 1, dependencyTasks: 0 },
};

const response = () => Response.json({
  projects: [{ projectId: "project-1", name: "上海项目", haGroupId: "ha-1", bindingVersion: 2 }],
  batches: [],
  manifest,
});

describe("GatewayMigrationPanel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("stays collapsed and sends no request until opened", () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    render(<GatewayMigrationPanel companyId="company-1" />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "展开迁移面板" })).toBeTruthy();
  });

  it("loads the manifest after expanding", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    render(<GatewayMigrationPanel companyId="company-1" />);

    fireEvent.click(screen.getByRole("button", { name: "展开迁移面板" }));
    await waitFor(() => expect(screen.getByText("迁移清单")).toBeTruthy());
    expect(screen.getByText(/git-token/)).toBeTruthy();
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/api/companies/company-1/gateway-migrations");
  });
});
