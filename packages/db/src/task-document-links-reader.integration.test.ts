import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// 只替换旧鉴权的默认单例入口，所有鉴权查询显式注入隔离client，禁止加载项目.env。
vi.mock("./prisma", () => ({ prisma: {} }));
import { assertCanReadDocument, assertCanReadProject } from "./access-control";
import { assertCanReadSpace } from "./spaces";
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { createConnection, type Connection } from "mysql2/promise";
import { readTaskDocumentLinksPage } from "./task-document-links-reader";

const enabled = process.env.HUMANTHREAD_DOCLINKS_IT_ENABLED === "1";
const digest = (value: string) => createHash("md5").update(value).digest("hex");
const fixtureModels = ["Space", "Project", "ProjectMember", "CompanyMember", "Document", "TaskDocumentLink", "DocumentDirectory", "DocumentPermission"];
// 从生成client元数据覆盖完整scalar列，避免旧鉴权隐式选择主键/全scalar引发漏列。
// 仅内置模型列表可成为标识符；全部fixture标识字段用32位摘要，脏数据测试故意不加FK。
function fixtureDefinitions() {
  return fixtureModels.map((name) => {
    const model = Prisma.dmmf.datamodel.models.find((entry) => entry.name === name)!;
    const columns = model.fields.filter((field) => field.kind !== "object").map((field) => {
      const identifier = field.name === "id" || field.name.endsWith("Id") || field.name.endsWith("Digest");
      const type = identifier ? "CHAR(32)" : field.type === "DateTime" ? "DATETIME(3)"
        : field.type === "Int" ? "INT" : field.type === "BigInt" ? "BIGINT"
          : field.type === "Boolean" ? "BOOLEAN" : field.type === "Json" ? "JSON"
            : field.type === "Float" || field.type === "Decimal" ? "DOUBLE" : "LONGTEXT";
      const suffix = field.name === "id" ? " PRIMARY KEY" : ["createdAt", "updatedAt"].includes(field.name) ? " DEFAULT CURRENT_TIMESTAMP(3)" : " NULL";
      return `\`${field.dbName ?? field.name}\` ${type}${suffix}`;
    });
    return `\`${model.dbName ?? model.name}\` (${columns.join(",")})`;
  });
}

it("fixture包含八个真实模型全部scalar列且标识字段均固定32位", () => {
  const definitions = fixtureDefinitions();
  expect(definitions).toHaveLength(8);
  for (const name of ["CompanyMember", "ProjectMember"]) {
    expect(definitions.find((definition) => definition.startsWith(`\`${name}\``))).toMatch(/`id` CHAR\(32\) PRIMARY KEY/u);
    expect(definitions.find((definition) => definition.startsWith(`\`${name}\``))).toContain("`updatedAt`");
  }
});

describe.skipIf(!enabled)("隔离真实数据库文档关联CTE", () => {
  let connection: Connection;
  let client: PrismaClient;
  const user = digest("user"); const task = digest("task");
  const personal = digest("personal"); const company = digest("company"); const other = digest("other");
  const companyId = digest("company-id");
  const expected: string[] = [];
  const names = ["Space", "Project", "ProjectMember", "CompanyMember", "ProjectDocument", "TaskDocumentLink", "DocumentDirectory", "DocumentPermission"];
  beforeAll(async () => {
    const raw = process.env.HUMANTHREAD_DOCLINKS_IT_URL;
    if (process.env.HUMANTHREAD_DOCLINKS_IT_PURPOSE !== "isolated-doclinks-fixture-v1" || !raw) throw new Error("fixture gate required");
    let url: URL;
    try { url = new URL(raw); } catch { throw new Error("invalid isolated fixture URL"); }
    if (url.protocol !== "mysql:" || url.hostname !== "127.0.0.1" || !/^ht_doclinks_it(?:_[a-z0-9]+)?$/u.test(url.pathname.slice(1))
      || Number(url.port) < 1024 || Number(url.port) === 3306 || url.search || url.hash) throw new Error("unsafe fixture destination");
    connection = await createConnection(raw);
    const [markers] = await connection.query("SELECT purpose FROM __ht_doclinks_fixture_purpose");
    if (!Array.isArray(markers) || markers.length !== 1 || (markers[0] as { purpose: string }).purpose !== "isolated-doclinks-fixture-v1") throw new Error("fixture marker required");
    const [tables] = await connection.query("SHOW TABLES");
    if (!Array.isArray(tables) || tables.length !== 1) throw new Error("fixture database must be empty except marker");
    const definitions = fixtureDefinitions();
    for (const definition of definitions) await connection.query(`CREATE TABLE ${definition}`);
    expect(names).toHaveLength(definitions.length);
    await connection.execute("INSERT INTO Space (id,type,ownerUserId,companyId,status) VALUES (?, 'personal', ?, NULL, 'active'), (?, 'company', NULL, ?, 'active'), (?, 'personal', ?, NULL, 'active')", [personal, user, company, companyId, other, digest("someone")]);
    await connection.execute("INSERT INTO CompanyMember (id,companyId,userId,status,role) VALUES (?, ?, ?, 'active', 'viewer')", [digest("company-member"), companyId, user]);
    client = new PrismaClient({ adapter: new PrismaMariaDb(raw) });
    // Fixture只用绑定参数；不引用项目.env、不调用全局Prisma、不drop/truncate任何表。
  }, 30_000);
  afterAll(async () => { await client?.$disconnect(); await connection?.end(); });

  async function link(label: string, spaceId: string, options: { project?: string; directory?: string; deleted?: boolean; readable?: boolean } = {}) {
    const id = digest(label); const linkId = digest(`link:${label}`);
    await connection.execute("INSERT INTO ProjectDocument (id,spaceId,projectId,directoryId,title,path,version,deletedAt) VALUES (?, ?, ?, ?, ?, ?, 1, ?)", [id, spaceId, options.project ?? null, options.directory ?? null, label, `${label}.md`, options.deleted ? new Date() : null]);
    await connection.execute("INSERT INTO TaskDocumentLink (id,taskId,documentId,createdAt) VALUES (?, ?, ?, ?)", [linkId, task, id, new Date("2026-01-01T00:00:00Z")]);
    if (options.readable) expected.push(linkId);
    return id;
  }
  async function grant(label: string, spaceId: string, document: string | null, directory: string | null, permission = "read", revoked = false) {
    await connection.execute("INSERT INTO DocumentPermission (id,spaceDigest,userDigest,documentDigest,directoryDigest,permission,revokedAt) VALUES (?, ?, ?, ?, ?, ?, ?)", [digest(`grant:${label}`), digest(spaceId), digest(user), document ? digest(document) : null, directory ? digest(directory) : null, permission, revoked ? new Date() : null]);
  }
  async function page(spaceId: string, limit = 100, cursor?: { createdAt: Date; id: string }) {
    return client.$transaction((tx) => readTaskDocumentLinksPage({ tx, userId: user, taskId: task, spaceId, limit, ...(cursor ? { cursor } : {}) }), { isolationLevel: "RepeatableRead" });
  }

  it("真实权限矩阵：基础read、授予、撤销、类型隔离、跨空间与循环", async () => {
    await link("personal-owner", personal, { readable: true });
    const privateProject = digest("private"); const visibleProject = digest("visible");
    await connection.execute("INSERT INTO Project (id,spaceId,visibility) VALUES (?, ?, 'private'), (?, ?, 'space')", [privateProject, company, visibleProject, company]);
    await link("viewer-private-deny", company, { project: privateProject });
    await link("viewer-visible", company, { project: visibleProject, readable: true });
    const direct = await link("direct", other, { readable: true }); await grant("direct", other, direct, null);
    const revoked = await link("revoked", other); await grant("revoked", other, revoked, null, "read", true);
    const invalid = await link("invalid", other); await grant("invalid", other, invalid, null, "deny");
    const uppercase = await link("uppercase-grant", other); await grant("uppercase", other, uppercase, null, "READ");
    const deleted = await link("deleted", other, { deleted: true }); await grant("deleted", other, deleted, null);
    const wrongProject = await link("wrong-project", other, { project: privateProject }); await grant("wrong-project", other, wrongProject, null);
    const dirs = [0, 1, 2, 3].map((index) => digest(`dir:${index}`));
    for (let index = 0; index < dirs.length; index++) await connection.execute("INSERT INTO DocumentDirectory (id,spaceId,parentId) VALUES (?, ?, ?)", [dirs[index], other, dirs[(index + 1) % dirs.length]]);
    const nested = await link("ancestor-cycle", other, { directory: dirs[0]!, readable: true });
    await grant("ancestor", other, null, dirs[3]!); await grant("duplicate", other, nested, null, "manage");
    const crossDir = digest("cross-dir"); await connection.execute("INSERT INTO DocumentDirectory (id,spaceId,parentId) VALUES (?, ?, NULL)", [crossDir, company]);
    await link("cross-directory", other, { directory: crossDir }); await grant("cross-directory", other, null, crossDir);
    const typeConfusion = await link("type-confusion", other); await grant("type-confusion", other, null, typeConfusion);
    const found: string[] = [];
    for (const spaceId of [personal, company, other]) {
      let cursor: { createdAt: Date; id: string } | undefined;
      const first = await page(spaceId, 1); const total = first.total;
      let current = first;
      for (let index = 0; index < 30; index++) {
        found.push(...current.items.map((item) => item.id));
        expect(current.total).toBe(total);
        if (!current.hasMore) break;
        cursor = current.nextPosition!; current = await page(spaceId, 1, cursor);
      }
    }
    expect(found.sort()).toEqual(expected.sort());
    expect(new Set(found).size).toBe(found.length);
  });

  it("正常数据与原assertCanReadDocument真实查询对照，公司各角色与个人协作者一致", async () => {
    const normal: Array<[string, string]> = [
      ["personal-owner", personal], ["viewer-private-deny", company], ["viewer-visible", company],
      ["direct", other], ["revoked", other], ["invalid", other], ["uppercase-grant", other],
    ];
    async function legacyAllowed(documentId: string) {
      const denied = new Set(["Document access denied", "Project access denied", "Space access denied"]);
      let dependencyError: unknown;
      async function preserveDbFailure<T>(query: () => Promise<T>): Promise<T> {
        try { return await query(); } catch (error) {
          if (!(error instanceof Error) || !denied.has(error.message)) dependencyError = error;
          throw error;
        }
      }
      let allowed = false;
      try {
        await assertCanReadDocument({ userId: user, documentId, db: client as never,
          dependencies: {
            assertCanReadProject: (input) => preserveDbFailure(() => assertCanReadProject({ ...input, db: client as never })),
            assertCanReadSpace: (input) => preserveDbFailure(() => assertCanReadSpace({ ...input, db: client as never })),
          },
        });
        allowed = true;
      } catch (error) {
        if (!(error instanceof Error) || !denied.has(error.message)) throw error;
      }
      if (dependencyError) throw dependencyError;
      return allowed;
    }
    for (const [label, spaceId] of normal) {
      expect((await page(spaceId)).items.some((item) => item.document.id === digest(label))).toBe(await legacyAllowed(digest(label)));
    }
    const privateProject = digest("private");
    for (const role of ["viewer", "member", "admin", "owner", "unknown", "ADMIN"]) {
      await connection.execute("UPDATE CompanyMember SET role = ? WHERE companyId = ? AND userId = ?", [role, companyId, user]);
      for (const member of [false, true]) {
        if (member) await connection.execute("INSERT INTO ProjectMember (id,projectId,userId,status,role) VALUES (?, ?, ?, 'active', 'contributor')", [digest("project-member"), privateProject, user]);
        const sqlAllowed = (await page(company)).items.some((item) => item.document.id === digest("viewer-private-deny"));
        expect(sqlAllowed).toBe(await legacyAllowed(digest("viewer-private-deny")));
        if (member) await connection.execute("DELETE FROM ProjectMember WHERE projectId = ? AND userId = ?", [privateProject, user]);
      }
    }
    await connection.execute("UPDATE CompanyMember SET role = 'viewer' WHERE companyId = ? AND userId = ?", [companyId, user]);
    await connection.execute("UPDATE CompanyMember SET status = 'ACTIVE' WHERE companyId = ? AND userId = ?", [companyId, user]);
    expect((await page(company)).items).toEqual([]);
    expect(await legacyAllowed(digest("viewer-visible"))).toBe(false);
    await connection.execute("UPDATE CompanyMember SET status = 'active' WHERE companyId = ? AND userId = ?", [companyId, user]);
    await connection.execute("UPDATE Space SET status = 'ACTIVE' WHERE id = ?", [personal]);
    expect((await page(personal)).items).toEqual([]);
    expect(await legacyAllowed(digest("personal-owner"))).toBe(false);
    await connection.execute("UPDATE Space SET status = 'active' WHERE id = ?", [personal]);
    const personalProject = digest("personal-project");
    await connection.execute("INSERT INTO Project (id,spaceId,visibility) VALUES (?, ?, 'private')", [personalProject, other]);
    const shared = await link("personal-collaborator", other, { project: personalProject });
    expect((await page(other)).items.some((item) => item.document.id === shared)).toBe(false);
    await connection.execute("INSERT INTO ProjectMember (id,projectId,userId,status,role) VALUES (?, ?, ?, 'active', 'viewer')", [digest("personal-project-member"), personalProject, user]);
    expect((await page(other)).items.some((item) => item.document.id === shared)).toBe(await legacyAllowed(shared));
    // 清除本case的协作成员，使后续基础count矩阵口径不变。
    await connection.execute("DELETE FROM ProjectMember WHERE projectId = ? AND userId = ?", [personalProject, user]);
  });

  it("超过一百个无权限链接不遮住后方授权项，SQL先授权再LIMIT", async () => {
    for (let index = 0; index < 110; index++) await link(`denied:${index}`, other);
    const target = await link("last-granted", other); await grant("last-granted", other, target, null);
    const result = await page(other);
    expect(result.items.some((item) => item.document.id === target)).toBe(true);
    expect(result.total).toBe(3);
  });

  it("递归预算截断必须异常或完整性哨兵拒绝，不能返回部分数据", async () => {
    // MySQL8.4会抛递归异常；MariaDB10.11可能返回warning和截断集，reader哨兵必须拒绝。
    await client.$transaction(async (tx) => {
      const version = await tx.$queryRaw<Array<{ version: string }>>`SELECT VERSION() AS version`;
      const maria = version[0]!.version.includes("MariaDB");
      if (maria) await tx.$executeRawUnsafe("SET SESSION max_recursive_iterations = 1");
      else await tx.$executeRawUnsafe("SET SESSION cte_max_recursion_depth = 1");
      try {
        await expect(readTaskDocumentLinksPage({ tx, userId: user, taskId: task, spaceId: other, limit: 10 })).rejects.toBeDefined();
      } finally {
        if (maria) await tx.$executeRawUnsafe("SET SESSION max_recursive_iterations = DEFAULT");
        else await tx.$executeRawUnsafe("SET SESSION cte_max_recursion_depth = DEFAULT");
      }
    }, { isolationLevel: "RepeatableRead" });
  });
});
