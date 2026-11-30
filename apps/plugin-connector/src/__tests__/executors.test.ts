import { describe, expect, it } from "vitest";

import { dialectFromUrl, parseMySqlUrl } from "../executors/database";
import { createMySqlReadOnlyExecutor } from "../executors/database";

describe("只读查询执行器", () => {
  it("解析 mysql 连接串，口令不进入可打印结构以外的位置", () => {
    const target = parseMySqlUrl("mysql://reader:p%40ss@192.0.2.10:3306/humanthread");
    expect(target).toEqual({
      host: "192.0.2.10",
      port: 3306,
      user: "reader",
      password: "p@ss",
      database: "humanthread",
    });
  });

  it("拒绝非 mysql 协议与缺库名的连接串", () => {
    expect(() => parseMySqlUrl("postgres://reader:pw@host/db")).toThrow(/mysql:/u);
    expect(() => parseMySqlUrl("mysql://reader:pw@192.0.2.10:3306/")).toThrow(/host and database/u);
  });

  it("方言由连接串前缀决定，配置不会与之矛盾", () => {
    expect(dialectFromUrl("mysql://a:b@h:3306/d")).toBe("mysql");
    expect(dialectFromUrl("postgres://a:b@h:5432/d")).toBe("postgres");
    expect(dialectFromUrl("postgresql://a:b@h:5432/d")).toBe("postgres");
  });

  it("执行器在方言不匹配时立即报错，不去连库", async () => {
    const executor = createMySqlReadOnlyExecutor({ connectionString: "mysql://a:b@127.0.0.1:3306/d" });
    await expect(executor({ dialect: "postgres", sql: "select 1", parameters: [] }))
      .rejects.toThrow(/non-mysql/u);
  });
});
