import { describe, expect, it } from "vitest";
import { PROJECT_SETTINGS_TABS, resolveProjectSettingsTab } from "./page";

describe("项目设置页签收敛（简称并入概览，移除 Loop 工作流与开箱向导）", () => {
  it("页签只剩概览、执行网关、环境与凭证", () => {
    expect([...PROJECT_SETTINGS_TABS]).toEqual(["overview", "gateway", "environment"]);
  });

  it("旧的简称 / Loop / 开箱向导链接回落到概览而不是 404", () => {
    expect(resolveProjectSettingsTab({ tab: "short-code" })).toBe("overview");
    expect(resolveProjectSettingsTab({ tab: "loops" })).toBe("overview");
    expect(resolveProjectSettingsTab({ tab: "onboarding" })).toBe("overview");
  });

  it("保留原有可用的页签与默认值", () => {
    expect(resolveProjectSettingsTab({})).toBe("overview");
    expect(resolveProjectSettingsTab({ tab: "gateway" })).toBe("gateway");
    expect(resolveProjectSettingsTab({ tab: "environment" })).toBe("environment");
    expect(resolveProjectSettingsTab({ tab: "unknown" })).toBe("overview");
  });
});
