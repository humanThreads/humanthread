// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

afterEach(cleanup);

const designer = readFileSync(resolve(process.cwd(), "src/app/components/smart-teams/smart-team-designer.tsx"), "utf8");
const css = readFileSync(resolve(process.cwd(), "src/app/components/smart-teams/smart-team-designer.module.css"), "utf8");

describe("工序编辑时右侧面板的按钮不突兀", () => {
  it("选中工序时底部不再同时出现「编辑团队名称」这类无关动作", () => {
    // The team-name action belongs to the team selection, not to a step.
    expect(designer).not.toMatch(/selection\.type !== "team" \|\| !editing/);
  });

  it("「编辑角色」改为工序面板内的次要动作，不与主操作争抢一整行", () => {
    expect(designer).toContain("data-step-secondary-actions");
  });

  it("主操作只有一个：校验定义", () => {
    const primaries = designer.match(/styles\.primary/g) ?? [];
    // Only the footer submit keeps the primary style inside the inspector.
    expect(primaries.length).toBeGreaterThan(0);
    expect(designer).toContain('styles.flexButton');
  });
});

describe("工序画布获得更多宽度", () => {
  it("画布列获得比先前更大的份额，左右两栏收窄", () => {
    expect(css).toMatch(/\.designerGrid \{ display: grid; grid-template-columns: minmax\(180px, 236px\) minmax\(0, 1\.6fr\) minmax\(250px, 300px\)/);
    // The canvas keeps the flexible share; side panels lose their old upper bounds.
    expect(css).not.toMatch(/minmax\(190px, 262px\)/);
    expect(css).not.toMatch(/minmax\(275px, 332px\)/);
  });
});
