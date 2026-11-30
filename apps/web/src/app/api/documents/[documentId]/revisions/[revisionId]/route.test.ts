import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertCanReadDocument, prisma } from "@humanthread/db";
import { resolveWorkbenchApiActor } from "@/lib/workbench/workbench-api-session";
import { GET } from "./route";

vi.mock("@/lib/workbench/workbench-api-session", () => ({
  resolveWorkbenchApiActor: vi.fn().mockResolvedValue({ userId: "user_session" }),
}));
vi.mock("@humanthread/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@humanthread/db")>(),
  assertCanReadDocument: vi.fn().mockResolvedValue({ documentId: "doc_1", role: "viewer" }),
  prisma: { documentRevision: { findFirst: vi.fn() } },
}));

const context = { params: Promise.resolve({ documentId: "doc_1", revisionId: "revision_2" }) };
const findFirst = vi.mocked(prisma.documentRevision.findFirst);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveWorkbenchApiActor).mockResolvedValue({ userId: "user_session" } as never);
  vi.mocked(assertCanReadDocument).mockResolvedValue({ documentId: "doc_1", role: "viewer" } as never);
});

describe("GET /api/documents/[documentId]/revisions/[revisionId]", () => {
  it("returns one revision body after checking document access", async () => {
    findFirst.mockResolvedValue({
      id: "revision_2",
      documentId: "doc_1",
      version: 2,
      contentMarkdown: "# Historical version",
      source: "web",
      createdAt: new Date("2026-07-21T00:00:00.000Z"),
      createdById: "user_1",
    } as never);

    const response = await GET(new Request("http://localhost/api/documents/doc_1/revisions/revision_2"), context);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      revision: { id: "revision_2", contentMarkdown: "# Historical version", contentLoaded: true },
    });
    expect(assertCanReadDocument).toHaveBeenCalledWith({ userId: "user_session", documentId: "doc_1" });
    // The revision must belong to the document in the path.
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "revision_2", documentId: "doc_1" },
    }));
  });

  it("rejects a revision from another document as not found", async () => {
    findFirst.mockResolvedValue(null);

    const response = await GET(new Request("http://localhost/api/documents/doc_1/revisions/revision_9"), context);

    expect(response.status).toBe(404);
  });

  it("does not read revision content when document access is denied", async () => {
    vi.mocked(assertCanReadDocument).mockRejectedValue(new Error("Document access denied"));

    const response = await GET(new Request("http://localhost/api/documents/doc_1/revisions/revision_2"), context);

    expect(response.status).toBe(403);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
