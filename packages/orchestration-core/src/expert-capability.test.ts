import { describe, expect, it } from "vitest";
import {
  authorizeCapabilityVersion,
  checkCapabilityReadiness,
  publishCapabilityVersion,
  validateCapabilityDefinition,
  type CapabilityDefinition,
  type CapabilityReadinessInput,
} from "./expert-capability";

const definition = (): CapabilityDefinition => ({
  key: "analyze-metrics",
  name: "指标口径核验",
  professionalSummary: "核验指标口径、埋点和数据范围，能指出结论的适用边界。",
  inputs: [{ key: "metric-spec", name: "指标口径", required: true }],
  outputs: [{ key: "analysis-report", name: "分析报告", required: true }],
  toolKeys: ["read_task", "read_document"],
  pluginKeys: ["analytics"],
  modelPolicy: { provider: "codex", model: "gpt-5", siteId: "site-1" },
  validationSamples: [{ name: "口径样例", input: { metric: "retention" }, expectedOutputKeys: ["analysis-report"] }],
  source: { kind: "loop", ref: "loop_definition_0b856c19", version: "3" },
});

const snapshot = () => publishCapabilityVersion({ capabilityId: "cap_1", version: 1, definition: definition(), publishedAt: "2026-11-22T08:00:00.000Z" });

const readiness = (): CapabilityReadinessInput => ({
  projectId: "project_1",
  capability: { id: "cap_1", publishedVersion: 1, definition: definition() },
  requestedVersion: 1,
  grant: { id: "grant_1", projectId: "project_1", capabilityId: "cap_1", version: 1, status: "active", pluginKeys: ["analytics"] },
  profile: { id: "profile_1", status: "active", provider: "codex", model: "gpt-5", providerConfigReady: true },
  readyToolKeys: new Set(["read_task", "read_document"]),
  readyPluginKeys: new Set(["analytics"]),
  workerReady: true,
});

describe("专家能力定义与发布", () => {
  it("接受完整能力定义，并冻结不可变版本与稳定摘要", () => {
    const issues = validateCapabilityDefinition(definition());
    expect(issues).toEqual([]);
    const first = snapshot();
    const second = snapshot();
    expect(first.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(first.checksum).toBe(second.checksum);
    expect(first.definition).not.toBe(definition());
    const mutable = definition();
    const published = publishCapabilityVersion({ capabilityId: "cap_1", version: 1, definition: mutable, publishedAt: "2026-11-22T08:00:00.000Z" });
    mutable.name = "被修改";
    mutable.outputs[0]!.name = "被修改";
    expect(published.definition.name).toBe("指标口径核验");
    expect(published.definition.outputs[0]!.name).toBe("分析报告");
  });

  it("拒绝重复标识、空专业说明、无产物、无效模型与未知校验产物", () => {
    const invalid = definition();
    invalid.key = "";
    invalid.professionalSummary = "";
    invalid.inputs.push({ key: "metric-spec", name: "重复口径", required: false });
    invalid.outputs = [];
    invalid.toolKeys = ["read_task", "read_task"];
    invalid.pluginKeys = ["analytics", "analytics"];
    invalid.modelPolicy = { provider: "", model: "", siteId: "" };
    invalid.validationSamples[0]!.expectedOutputKeys = ["unknown-output"];
    expect(validateCapabilityDefinition(invalid)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "invalid_key" }),
      expect.objectContaining({ code: "missing_professional_summary" }),
      expect.objectContaining({ code: "duplicate_input", key: "metric-spec" }),
      expect.objectContaining({ code: "missing_output" }),
      expect.objectContaining({ code: "duplicate_tool", key: "read_task" }),
      expect.objectContaining({ code: "duplicate_plugin", key: "analytics" }),
      expect.objectContaining({ code: "invalid_model_policy" }),
      expect.objectContaining({ code: "unknown_validation_output", key: "unknown-output" }),
    ]));
  });

  it("没有来源、没有校验样例或超出边界时拒绝发布", () => {
    const invalid = definition();
    invalid.source = undefined;
    invalid.validationSamples = [];
    invalid.inputs = Array.from({ length: 65 }, (_, index) => ({ key: `input-${index}`, name: `输入${index}`, required: false }));
    expect(validateCapabilityDefinition(invalid)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "missing_source" }),
      expect.objectContaining({ code: "missing_validation_sample" }),
      expect.objectContaining({ code: "too_many_inputs" }),
    ]));
  });
});

describe("项目授权与就绪", () => {
  it("能力已发布、项目授权、执行配置与执行器都就绪时返回 ready", () => {
    expect(snapshot().definition.name).toBe(definition().name);
    const result = checkCapabilityReadiness(readiness());
    expect(result).toMatchObject({ ready: true, reason: "ready" });
    expect(result.evidence).toMatchObject({ projectId: "project_1", capabilityId: "cap_1", version: 1 });
  });

  it("跨项目、撤权与版本不可用优先拒绝", () => {
    const cross = readiness();
    cross.grant = { ...cross.grant!, projectId: "project_other" };
    expect(checkCapabilityReadiness(cross)).toMatchObject({ ready: false, reason: "project_not_granted" });

    const revoked = readiness();
    revoked.grant = { ...revoked.grant!, status: "revoked" };
    expect(checkCapabilityReadiness(revoked)).toMatchObject({ ready: false, reason: "grant_revoked" });

    const version = readiness();
    version.requestedVersion = 2;
    expect(checkCapabilityReadiness(version)).toMatchObject({ ready: false, reason: "version_not_available" });

    const unpublished = readiness();
    unpublished.capability = { ...unpublished.capability, publishedVersion: 0 };
    expect(checkCapabilityReadiness(unpublished)).toMatchObject({ ready: false, reason: "not_published" });
  });

  it("按固定顺序给出执行配置、模型站点、工具、插件与 Worker 缺失原因", () => {
    const noProfile = readiness();
    noProfile.profile = null;
    expect(checkCapabilityReadiness(noProfile).reason).toBe("profile_missing");

    const disabled = readiness();
    disabled.profile = { ...disabled.profile!, status: "disabled" };
    expect(checkCapabilityReadiness(disabled).reason).toBe("profile_disabled");

    const noModel = readiness();
    noModel.profile = { ...noModel.profile!, providerConfigReady: false };
    expect(checkCapabilityReadiness(noModel).reason).toBe("model_site_missing");

    const provider = readiness();
    provider.profile = { ...provider.profile!, provider: "claude" };
    expect(checkCapabilityReadiness(provider).reason).toBe("provider_mismatch");

    const tool = readiness();
    tool.readyToolKeys = new Set(["read_task"]);
    expect(checkCapabilityReadiness(tool).reason).toBe("tool_not_authorized");

    const plugin = readiness();
    plugin.readyPluginKeys = new Set();
    expect(checkCapabilityReadiness(plugin).reason).toBe("plugin_not_granted");

    const worker = readiness();
    worker.workerReady = false;
    expect(checkCapabilityReadiness(worker).reason).toBe("worker_missing");
  });

  it("新版本发布不改变已授版本；撤权对新领取与结果受理同时生效", () => {
    const grant = readiness().grant!;
    expect(authorizeCapabilityVersion(grant, { projectId: "project_1", capabilityId: "cap_1", version: 1 }))
      .toMatchObject({ ok: true });
    const next = publishCapabilityVersion({ capabilityId: "cap_1", version: 2, definition: definition(), publishedAt: "2026-11-22T09:00:00.000Z" });
    expect(next.version).toBe(2);
    expect(authorizeCapabilityVersion(grant, { projectId: "project_1", capabilityId: "cap_1", version: 1 }))
      .toMatchObject({ ok: true });
    expect(authorizeCapabilityVersion(grant, { projectId: "project_1", capabilityId: "cap_1", version: 2 }))
      .toMatchObject({ ok: false, reason: "version_not_granted" });
    expect(authorizeCapabilityVersion({ ...grant, status: "revoked" }, { projectId: "project_1", capabilityId: "cap_1", version: 1 }))
      .toMatchObject({ ok: false, reason: "grant_revoked" });
    expect(authorizeCapabilityVersion({ ...grant, projectId: "project_other" }, { projectId: "project_1", capabilityId: "cap_1", version: 1 }))
      .toMatchObject({ ok: false, reason: "project_not_granted" });
  });
});
