import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createWorkerTuiPageRegistry } from "./tui-page-registry";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-tui-page-registry-"));
  roots.push(root);
  await mkdir(join(root, "pages"), { recursive: true });
  await writeFile(join(root, "pages", "index.html"), "<p>review</p>", "utf8");
  return root;
}

describe("Worker TUI page registry", () => {
  it("serves a registered interaction through one shared relay handler", async () => {
    const root = await fixture();
    const registry = createWorkerTuiPageRegistry({ rootDirectory: root });
    await registry.register({ interactionId: "interaction_1", entryPath: "pages/index.html", assets: [] });

    const response = await registry.handlePageProxyRequest({
      requestId: "request_1",
      interactionId: "interaction_1",
      method: "GET",
      path: "/pages/index.html",
      headers: {},
    });

    expect(response.status).toBe(200);
    expect(Buffer.from(response.bodyBase64, "base64").toString("utf8")).toContain("review");
    await registry.close();
  });

  it("waits for a new submission after the same Attempt acknowledges a review round", async () => {
    const registry=createWorkerTuiPageRegistry({rootDirectory:await fixture()});
    await registry.register({interactionId:"interaction_1",entryPath:"pages/index.html",assets:[]});
    registry.deliverCallback("interaction_1",{submissionId:"first",answers:{decision:["revise"]},body:"修改",occurredAt:new Date()});
    expect((await registry.waitForCallback("interaction_1")).submissionId).toBe("first");
    registry.acknowledgeCallback("interaction_1","first");
    const next=registry.waitForCallback("interaction_1");
    expect(registry.deliverCallback("interaction_1",{submissionId:"second",answers:{decision:["confirm"]},body:"确认",occurredAt:new Date()})).toEqual({accepted:true,duplicate:false});
    expect((await next).submissionId).toBe("second");
    expect(registry.deliverCallback("interaction_1",{submissionId:"first",answers:{},body:"",occurredAt:new Date()})).toEqual({accepted:true,duplicate:true});
    await registry.close();
  });

  it("rejects requests for an unknown interaction", async () => {
    const root = await fixture();
    const registry = createWorkerTuiPageRegistry({ rootDirectory: root });

    await expect(registry.handlePageProxyRequest({
      requestId: "request_2",
      interactionId: "missing",
      method: "GET",
      path: "/pages/index.html",
      headers: {},
    })).rejects.toMatchObject({ code: "tui_page_not_found" });
    await registry.close();
  });
});
