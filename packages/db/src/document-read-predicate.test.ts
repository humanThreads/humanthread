import { describe, expect, it } from "vitest";
import { buildTaskDocumentReadSql } from "./document-read-predicate";

describe("文档读取参数化SQL合同", () => {
  it("所有外部值绑定且页与总量共用权限CTE，循环不累加路径", () => {
    const input = { userId: "user' OR 1=1 --", taskId: "task_secret", spaceId: "space_secret" };
    const sql = buildTaskDocumentReadSql(input);
    expect(sql.sql).toContain("WITH RECURSIVE");
    expect(sql.sql).toContain("UNION DISTINCT");
    expect(sql.sql).toContain("ProjectDocument");
    expect(sql.sql).toContain("incompleteAncestors");
    for (const value of Object.values(input)) expect(sql.sql).not.toContain(value);
    expect(sql.values).toContain(input.userId);
    expect(sql.values).toContain(input.taskId);
    expect(sql.values).toContain(input.spaceId);
    expect(sql.sql).toContain("parent.spaceId = ancestor.spaceId");
    expect(sql.sql).toContain("BINARY grant_row.permission");
    expect(sql.sql).toContain("BINARY company_member.role");
    expect(sql.sql).toContain("BINARY space.status");
    expect(sql.sql).not.toMatch(/depth\s*[+]|GROUP_CONCAT|queryRawUnsafe/u);
  });
});
