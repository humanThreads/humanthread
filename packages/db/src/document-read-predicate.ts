import { Prisma } from "@prisma/client";

/** 固定表名/别名的只读CTE；所有调用方值均作为绑定参数。
 * 文档有效目标先校验；基础权限或有效授予均可读取。授予不会被基础空间状态拦截。
 * 此paged读取器单独收紧旧脏数据：目录仅同空间，digest目标类型不混用。
 */
export function buildTaskDocumentReadSql(input: { userId: string; taskId: string; spaceId: string }): Prisma.Sql {
  return Prisma.sql`WITH RECURSIVE
    linked_documents AS (
      SELECT link.id, link.createdAt, doc.id AS documentId, doc.spaceId, doc.projectId,
             doc.directoryId, doc.title, doc.path, doc.version
      FROM TaskDocumentLink link JOIN ProjectDocument doc ON doc.id = link.documentId
      WHERE link.taskId = ${input.taskId} AND doc.spaceId = ${input.spaceId}
        AND doc.deletedAt IS NULL
        AND (doc.projectId IS NULL OR EXISTS (
          SELECT 1 FROM Project project_target WHERE project_target.id = doc.projectId
            AND project_target.spaceId = doc.spaceId
        ))
    ),
    ancestors (documentId, directoryId, parentId, spaceId) AS (
      SELECT doc.documentId, directory.id, directory.parentId, directory.spaceId
      FROM linked_documents doc JOIN DocumentDirectory directory
        ON directory.id = doc.directoryId AND directory.spaceId = doc.spaceId
      UNION DISTINCT
      SELECT ancestor.documentId, parent.id, parent.parentId, parent.spaceId
      FROM ancestors ancestor JOIN DocumentDirectory parent
        ON parent.id = ancestor.parentId AND parent.spaceId = ancestor.spaceId
    ),
    traversal_integrity AS (
      SELECT EXISTS (
        SELECT 1 FROM ancestors ancestor JOIN DocumentDirectory parent
          ON parent.id = ancestor.parentId AND parent.spaceId = ancestor.spaceId
        WHERE NOT EXISTS (SELECT 1 FROM ancestors visited
          WHERE visited.documentId = ancestor.documentId AND visited.directoryId = parent.id)
      ) OR EXISTS (
        SELECT 1 FROM linked_documents doc JOIN DocumentDirectory directory
          ON directory.id = doc.directoryId AND directory.spaceId = doc.spaceId
        WHERE NOT EXISTS (SELECT 1 FROM ancestors seeded
          WHERE seeded.documentId = doc.documentId AND seeded.directoryId = directory.id)
      ) AS incompleteAncestors
    ),
    readable_links AS (
      SELECT doc.id, doc.createdAt, doc.documentId, doc.title, doc.path, doc.version
      FROM linked_documents doc
      LEFT JOIN Space space ON space.id = doc.spaceId
      LEFT JOIN Project project ON project.id = doc.projectId
      WHERE (
        BINARY space.status = 'active' AND (
          (BINARY space.type = 'personal' AND space.ownerUserId IS NOT NULL AND space.companyId IS NULL
            AND (space.ownerUserId = ${input.userId} OR (
              doc.projectId IS NOT NULL AND EXISTS (SELECT 1 FROM ProjectMember member
                WHERE member.projectId = doc.projectId AND member.userId = ${input.userId} AND member.status = 'active')
            )))
          OR (BINARY space.type = 'company' AND space.ownerUserId IS NULL AND space.companyId IS NOT NULL
            AND EXISTS (SELECT 1 FROM CompanyMember company_member
              WHERE company_member.companyId = space.companyId AND company_member.userId = ${input.userId}
                AND BINARY company_member.status = 'active' AND (
                  (doc.projectId IS NULL AND BINARY company_member.role IN ('owner','admin','member','viewer'))
                  OR (doc.projectId IS NOT NULL AND (
                    BINARY company_member.role IN ('owner','admin')
                    OR (BINARY company_member.role = 'member' AND EXISTS (SELECT 1 FROM ProjectMember member
                      WHERE member.projectId = doc.projectId AND member.userId = ${input.userId} AND member.status = 'active'))
                    OR (BINARY company_member.role = 'viewer' AND (BINARY project.visibility = 'space' OR EXISTS (
                      SELECT 1 FROM ProjectMember member WHERE member.projectId = doc.projectId
                        AND member.userId = ${input.userId} AND member.status = 'active')))
                  ))
                ))
          )
        )
      ) OR EXISTS (
        SELECT 1 FROM DocumentPermission grant_row
        WHERE grant_row.spaceDigest = MD5(doc.spaceId) AND grant_row.userDigest = MD5(${input.userId})
          AND grant_row.revokedAt IS NULL AND BINARY grant_row.permission IN ('read','edit','manage')
          AND (grant_row.documentDigest = MD5(doc.documentId) OR EXISTS (
            SELECT 1 FROM ancestors ancestor WHERE ancestor.documentId = doc.documentId
              AND grant_row.directoryDigest = MD5(ancestor.directoryId)
          ))
      )
    ) `;
}
