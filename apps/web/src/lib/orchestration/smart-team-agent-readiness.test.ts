import { describe, expect, it } from "vitest";
import { describeAgentReadiness, summarizeAgentReadiness } from "./smart-team-agent-readiness";

describe("智能员工未就绪原因与修复入口", () => {
  it("没有执行配置时说明先建执行配置，并给出项目设置入口", () => {
    const view = describeAgentReadiness({ profileCount: 0, allowedProfileCount: 0, runnerAvailable: false, modelSiteAvailable: false });
    expect(view.ready).toBe(false);
    expect(view.reason).toContain("执行配置");
    expect(view.fixHref).toBeTruthy();
    expect(view.fixLabel).toContain("执行配置");
  });

  it("有 profile 但未加入项目白名单时，指出是项目未放行", () => {
    const view = describeAgentReadiness({ profileCount: 1, allowedProfileCount: 0, runnerAvailable: true, modelSiteAvailable: true });
    expect(view.ready).toBe(false);
    expect(view.reason).toContain("项目");
    expect(view.reason).toContain("放行");
  });

  it("已放行但缺 runner 时说明缺执行器，不比缺模型更模糊", () => {
    const view = describeAgentReadiness({ profileCount: 1, allowedProfileCount: 1, runnerAvailable: false, modelSiteAvailable: true });
    expect(view.ready).toBe(false);
    expect(view.reason).toContain("执行器");
  });

  it("已放行但缺模型站点时说明缺模型站点", () => {
    const view = describeAgentReadiness({ profileCount: 1, allowedProfileCount: 1, runnerAvailable: true, modelSiteAvailable: false });
    expect(view.ready).toBe(false);
    expect(view.reason).toContain("模型");
  });

  it("四项都满足才算就绪，且不再给出原因", () => {
    const view = describeAgentReadiness({ profileCount: 1, allowedProfileCount: 1, runnerAvailable: true, modelSiteAvailable: true });
    expect(view.ready).toBe(true);
    expect(view.reason).toBe("");
  });

  it("汇总时必须用服务端事实说明是否可绑定，不能只说未就绪", () => {
    const summary = summarizeAgentReadiness({
      profiles: [{ id: "a1", name: "Gelsang Codex", ready: false }],
      projectAllowsAny: true,
      runnerAvailable: false,
    });
    expect(summary.readyCount).toBe(0);
    expect(summary.total).toBe(1);
    expect(summary.hint).toContain("执行器");
    expect(summary.hint).not.toBe("");
  });
});
