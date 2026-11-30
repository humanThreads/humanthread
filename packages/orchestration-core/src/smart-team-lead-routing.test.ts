import { describe, expect, it } from "vitest";
import { normalizeLeadRoute, parseLeadRoute } from "./smart-team-lead-routing";

const roles = [
  { key: "planner", name: "品牌策划" },
  { key: "copywriter", name: "文案" },
  { key: "designer", name: "视觉" },
];

describe("负责人路由决策", () => {
  it("通用问题由负责人自己承接", () => {
    expect(normalizeLeadRoute({ kind: "lead" }, roles)).toEqual({ kind: "lead" });
  });

  it("交给单个角色", () => {
    expect(normalizeLeadRoute({ kind: "roles", roleKeys: ["copywriter"] }, roles))
      .toEqual({ kind: "roles", roleKeys: ["copywriter"] });
  });

  it("一份安排涉及多个角色时并行分发，去重保序", () => {
    expect(normalizeLeadRoute({ kind: "roles", roleKeys: ["designer", "copywriter", "designer"] }, roles))
      .toEqual({ kind: "roles", roleKeys: ["designer", "copywriter"] });
  });

  it("路由到未知角色时回退给负责人", () => {
    expect(normalizeLeadRoute({ kind: "roles", roleKeys: ["nobody"] }, roles)).toEqual({ kind: "lead" });
  });

  it("用户 @ 的角色优先，压过负责人自己的判断", () => {
    expect(normalizeLeadRoute({ kind: "lead" }, roles, ["copywriter"]))
      .toEqual({ kind: "roles", roleKeys: ["copywriter"] });
  });

  it("没有角色可用时一律由负责人承接", () => {
    expect(normalizeLeadRoute({ kind: "roles", roleKeys: ["planner"] }, [])).toEqual({ kind: "lead" });
  });

  it("能解析负责人输出的 JSON，坏数据回退 null", () => {
    expect(parseLeadRoute('{"kind":"roles","roleKeys":["copywriter"]}'))
      .toEqual({ kind: "roles", roleKeys: ["copywriter"] });
    expect(parseLeadRoute('{"kind":"lead"}')).toEqual({ kind: "lead" });
    expect(parseLeadRoute("not json")).toBeNull();
    expect(parseLeadRoute('{"kind":"roles","roleKeys":[]}')).toBeNull();
  });
});
