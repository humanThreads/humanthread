import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { listReadableDocumentIds } from "./access-control";

const digest = (value: string) => createHash("md5").update(value).digest("hex");

function baseDb(overrides: Record<string, unknown> = {}) {
  return {
    project: { findMany: vi.fn().mockResolvedValue([]) },
    documentPermission: { findMany: vi.fn().mockResolvedValue([]) },
    documentDirectory: { findMany: vi.fn().mockResolvedValue([]) },
    ...overrides,
  } as never;
}

describe("listReadableDocumentIds", () => {
  it("resolves a mixed space with a bounded number of queries", async () => {
    const db = baseDb({
      project: { findMany: vi.fn().mockResolvedValue([{ id: "project_1" }]) },
      documentDirectory: {
        findMany: vi.fn().mockResolvedValue([
          { id: "dir_child", parentId: "dir_parent" },
          { id: "dir_parent", parentId: null },
          { id: "dir_other", parentId: null },
        ]),
      },
      documentPermission: {
        findMany: vi.fn().mockResolvedValue([
          { permission: "read", documentDigest: digest("doc_granted"), directoryDigest: null },
          // A grant on the parent folder must cover its descendants.
          { permission: "edit", documentDigest: null, directoryDigest: digest("dir_parent") },
        ]),
      },
    });
    const findPermission = (db as unknown as { documentPermission: { findMany: ReturnType<typeof vi.fn> } }).documentPermission.findMany;

    const readable = await listReadableDocumentIds({
      userId: "user_1",
      spaceId: "space_1",
      documents: [
        { id: "doc_project", projectId: "project_1", directoryId: null },
        { id: "doc_space", projectId: null, directoryId: null },
        { id: "doc_granted", projectId: "project_private", directoryId: null },
        { id: "doc_inherited", projectId: "project_private", directoryId: "dir_child" },
        { id: "doc_no_grant", projectId: "project_private", directoryId: null },
        { id: "doc_unrelated", projectId: "project_private", directoryId: "dir_other" },
      ],
      db,
      dependencies: { assertCanReadSpace: vi.fn().mockResolvedValue({ role: "member" }) },
    });

    expect([...readable].sort()).toEqual(["doc_granted", "doc_inherited", "doc_project", "doc_space"]);
    // The whole space resolves with one project query, one grant query and one
    // directory query — not one round trip per document.
    expect(findPermission).toHaveBeenCalledTimes(1);
    // Revoked grants must never be loaded, otherwise a removed permission would
    // still grant access.
    expect(findPermission).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ revokedAt: null }),
    }));
  });

  it("walks multiple ancestor levels and honours folder grants", async () => {
    const db = baseDb({
      documentDirectory: {
        findMany: vi.fn().mockResolvedValue([
          { id: "dir_child", parentId: "dir_parent" },
          { id: "dir_parent", parentId: null },
        ]),
      },
      documentPermission: {
        findMany: vi.fn().mockResolvedValue([
          { permission: "read", documentDigest: null, directoryDigest: digest("dir_parent") },
        ]),
      },
    });

    const readable = await listReadableDocumentIds({
      userId: "user_1",
      spaceId: "space_1",
      documents: [
        { id: "doc_deep", projectId: "project_private", directoryId: "dir_child" },
        { id: "doc_elsewhere", projectId: "project_private", directoryId: null },
      ],
      db,
      dependencies: { assertCanReadSpace: vi.fn().mockRejectedValue(new Error("Space access denied")) },
    });

    expect([...readable]).toEqual(["doc_deep"]);
  });

  it("ignores revoked-only and malformed grants", async () => {
    const db = baseDb({
      documentPermission: {
        findMany: vi.fn().mockResolvedValue([
          { permission: "owner", documentDigest: digest("doc_1"), directoryDigest: null },
        ]),
      },
    });

    await expect(listReadableDocumentIds({
      userId: "user_1",
      spaceId: "space_1",
      documents: [{ id: "doc_1", projectId: "project_private", directoryId: null }],
      db,
      dependencies: { assertCanReadSpace: vi.fn().mockRejectedValue(new Error("denied")) },
    })).resolves.toEqual(new Set());
  });

  it("skips the database entirely when there are no documents", async () => {
    const db = baseDb();
    const findProjects = (db as unknown as { project: { findMany: ReturnType<typeof vi.fn> } }).project.findMany;

    await expect(listReadableDocumentIds({
      userId: "user_1",
      spaceId: "space_1",
      documents: [],
      db,
    })).resolves.toEqual(new Set());
    expect(findProjects).not.toHaveBeenCalled();
  });

  it("reuses caller-provided scope to avoid duplicate queries", async () => {
    const db = baseDb();
    const findProjects = (db as unknown as { project: { findMany: ReturnType<typeof vi.fn> } }).project.findMany;
    const findDirectories = (db as unknown as { documentDirectory: { findMany: ReturnType<typeof vi.fn> } }).documentDirectory.findMany;

    const readable = await listReadableDocumentIds({
      userId: "user_1",
      spaceId: "space_1",
      documents: [{ id: "doc_1", projectId: "project_1", directoryId: "dir_1" }],
      spaceAccess: { spaceId: "space_1", role: "member" },
      readableProjectIds: ["project_1"],
      directories: [{ id: "dir_1", parentId: null }],
      db,
    });

    expect([...readable]).toEqual(["doc_1"]);
    expect(findProjects).not.toHaveBeenCalled();
    expect(findDirectories).not.toHaveBeenCalled();
  });
});
