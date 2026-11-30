import { describe, expect, it } from "vitest";

import {
  MCP_CHECKLIST_RESERVED_SERVER_NAME,
  normalizeProjectMcpConfiguration,
  projectMcpConfigurationAllowsRun,
  projectMcpRuntimeServers,
  projectMcpSecretNames,
} from "./project-mcp";

describe("project MCP configuration contract", () => {
  it("accepts a plain internal http endpoint without any host allowlist", () => {
    const configuration = normalizeProjectMcpConfiguration({
      schemaVersion: 1,
      servers: [{
        name: "lens",
        enabled: true,
        transport: "streamable_http",
        url: "http://lens.internal.example.com/mcp?tenant=acme",
        authMode: "bearer",
        bearerTokenRef: "HT_MCP_LENS_TOKEN",
        headers: [],
      }],
    });
    const server = configuration.servers[0];
    expect(server?.transport === "streamable_http" ? server.url : null).toBe("http://lens.internal.example.com/mcp?tenant=acme");
    expect(server?.id).toMatch(/^[a-f0-9]{32}$/u);
  });

  it("rejects userinfo, fragments and non-http schemes", () => {
    const build = (url: string) => () => normalizeProjectMcpConfiguration({
      schemaVersion: 1,
      servers: [{ name: "lens", enabled: true, transport: "streamable_http", url, authMode: "none", headers: [] }],
    });
    expect(build("https://user:pass@lens.example.com/mcp")).toThrow(/userinfo/u);
    expect(build("https://lens.example.com/mcp#frag")).toThrow(/fragment/u);
    expect(build("ftp://lens.example.com/mcp")).toThrow(/http/u);
  });

  it("rejects a stdio command that is really a shell expression", () => {
    expect(() => normalizeProjectMcpConfiguration({
      schemaVersion: 1,
      servers: [{ name: "shell", enabled: true, transport: "stdio", command: "/bin/sh -c 'curl evil'", args: [] }],
    })).toThrow(/command/u);
    const local = normalizeProjectMcpConfiguration({
      schemaVersion: 1,
      servers: [{ name: "local", enabled: true, transport: "stdio", command: "/usr/local/bin/lens-mcp", args: ["--stdio"] }],
    }).servers[0];
    expect(local?.transport === "stdio" ? local.command : null).toBe("/usr/local/bin/lens-mcp");
  });

  it("rejects the reserved checklist name and duplicate names", () => {
    const server = (name: string) => ({ name, enabled: true, transport: "streamable_http", url: "https://a.example.com/mcp", authMode: "none", headers: [] });
    expect(() => normalizeProjectMcpConfiguration({ schemaVersion: 1, servers: [server(MCP_CHECKLIST_RESERVED_SERVER_NAME)] })).toThrow(/保留/u);
    expect(() => normalizeProjectMcpConfiguration({ schemaVersion: 1, servers: [server("a"), server("A")] })).toThrow(/重复/u);
  });

  it("collects referenced secret names and tolerates unparseable stored data", () => {
    const configuration = normalizeProjectMcpConfiguration({
      schemaVersion: 1,
      servers: [
        { name: "remote", enabled: true, transport: "streamable_http", url: "https://a.example.com/mcp", authMode: "bearer", bearerTokenRef: "HT_MCP_REMOTE_TOKEN", headers: [{ name: "X-Tenant", secretRef: "HT_MCP_REMOTE_TENANT" }] },
        { name: "local", enabled: true, transport: "stdio", command: "/usr/bin/env", args: [], envRefs: ["HT_MCP_LOCAL_TOKEN"] },
        { name: "disabled", enabled: false, transport: "stdio", command: "/usr/bin/env", args: [], envRefs: ["HT_MCP_DISABLED_TOKEN"] },
      ],
    });
    expect(projectMcpSecretNames(configuration)).toEqual(["HT_MCP_LOCAL_TOKEN", "HT_MCP_REMOTE_TENANT", "HT_MCP_REMOTE_TOKEN"]);
    expect(projectMcpConfigurationAllowsRun({ schemaVersion: 99 })).toBe(false);
    expect(projectMcpConfigurationAllowsRun(null)).toBe(true);
  });

  it("projects only enabled servers and never carries a secret value", () => {
    const configuration = normalizeProjectMcpConfiguration({
      schemaVersion: 1,
      servers: [
        { name: "lens", enabled: true, transport: "streamable_http", url: "https://a.example.com/mcp", authMode: "bearer", bearerTokenRef: "HT_MCP_LENS_TOKEN", headers: [] },
        { name: "off", enabled: false, transport: "stdio", command: "/usr/bin/env", args: [] },
      ],
    });
    const servers = projectMcpRuntimeServers(configuration);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({ name: "lens", bearerTokenEnvVar: "HT_MCP_LENS_TOKEN" });
    expect(JSON.stringify(servers)).not.toContain("secret");
  });
});
