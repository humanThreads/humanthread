import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 页面大标题占一行高度但不承载信息，导航已经表明当前位置。
 * 主工作页统一隐藏标题行，把高度留给内容。
 */
describe("主工作页隐藏重复的大标题", () => {
  for (const page of ["team", "tasks", "projects", "documents"]) {
    it(`${page} 页隐藏标题行`, async () => {
      const source = await readFile(join(process.cwd(), `src/app/${page}/page.tsx`), "utf8");
      expect(source).toContain("hidePageHeader");
    });
  }
});
