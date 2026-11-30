import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createWorkerTuiPageBridge,
  type WorkerPageCallback,
} from "./tui-page-bridge";

const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "humanthread-tui-page-"));
  roots.push(root);
  await mkdir(join(root, "pages"), { recursive: true });
  await writeFile(join(root, "pages", "index.html"), "<!doctype html><p>review</p>", "utf8");
  await writeFile(join(root, "pages", "style.css"), "body{color:#111}", "utf8");
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Worker TUI page bridge", () => {
  it("registers only bounded entry and asset paths inside the interaction root", async () => {
    const root = await fixture();
    const bridge = createWorkerTuiPageBridge({ interactionId: "interaction_1", rootDirectory: root });

    await expect(bridge.register({
      entryPath: "pages/index.html",
      assets: ["pages/style.css"],
    })).resolves.toEqual({ entryPath: "pages/index.html" });

    await expect(bridge.register({ entryPath: "/etc/passwd", assets: [] }))
      .rejects.toMatchObject({ code: "tui_page_path_invalid" });
    await expect(bridge.register({ entryPath: "../secret.html", assets: [] }))
      .rejects.toMatchObject({ code: "tui_page_path_invalid" });
    await expect(bridge.register({ entryPath: "pages/notes.txt", assets: [] }))
      .rejects.toMatchObject({ code: "tui_page_path_invalid" });
    await expect(bridge.register({
      entryPath: "pages/index.html",
      assets: ["pages/index.html"],
    })).rejects.toMatchObject({ code: "tui_page_path_invalid" });

    await bridge.close();
  });

  it("serves only allowlisted files and never exposes a directory listing", async () => {
    const root = await fixture();
    await writeFile(join(root, "pages", "other.html"), "<p>other</p>", "utf8");
    const bridge = createWorkerTuiPageBridge({ interactionId: "interaction_2", rootDirectory: root });
    await bridge.register({ entryPath: "pages/index.html", assets: ["pages/style.css"] });

    await expect(bridge.handleProxyRequest({
      requestId: "request_1",
      method: "GET",
      path: "/pages/index.html",
      headers: {},
    })).resolves.toMatchObject({ status: 200, contentType: "text/html; charset=utf-8" });

    await expect(bridge.handleProxyRequest({
      requestId: "request_2",
      method: "GET",
      path: "/pages",
      headers: {},
    })).resolves.toMatchObject({ status: 404 });
    await expect(bridge.handleProxyRequest({
      requestId: "request_3",
      method: "GET",
      path: "/pages/other.html",
      headers: {},
    })).resolves.toMatchObject({ status: 404 });

    await bridge.close();
  });

  it("serves the page for the exact Accept header the platform client sends", async () => {
    // The member's browser sends this literal header from the proxy frame. It
    // used to fail the allowlist because "image/*" was not listed, so every
    // page interaction answered 415 and the member saw a broken page.
    const root = await fixture();
    const bridge = createWorkerTuiPageBridge({ interactionId: "interaction_accept", rootDirectory: root });
    await bridge.register({ entryPath: "pages/index.html", assets: [] });

    await expect(bridge.handleProxyRequest({
      requestId: "request_accept",
      method: "GET",
      path: "/pages/index.html",
      headers: { accept: "text/html,text/css,application/json,image/*" },
    })).resolves.toMatchObject({ status: 200, contentType: "text/html; charset=utf-8" });

    // A wildcard subtype still cannot smuggle in a type the proxy never carries.
    await expect(bridge.handleProxyRequest({
      requestId: "request_accept_negative",
      method: "GET",
      path: "/pages/index.html",
      headers: { accept: "text/html,application/zip" },
    })).resolves.toMatchObject({ status: 415 });

    await bridge.close();
  });

  it("rejects disallowed methods and MIME types", async () => {
    const root = await fixture();
    const bridge = createWorkerTuiPageBridge({ interactionId: "interaction_3", rootDirectory: root });
    await bridge.register({ entryPath: "pages/index.html", assets: [] });

    await expect(bridge.handleProxyRequest({
      requestId: "request_4",
      method: "POST",
      path: "/pages/index.html",
      headers: {},
    })).resolves.toMatchObject({ status: 405 });
    await expect(bridge.handleProxyRequest({
      requestId: "request_5",
      method: "GET",
      path: "/pages/index.html",
      headers: { accept: "application/octet-stream" },
    })).resolves.toMatchObject({ status: 415 });

    await bridge.close();
  });

  it("binds the page service to loopback only", async () => {
    const root = await fixture();
    const bridge = createWorkerTuiPageBridge({ interactionId: "interaction_4", rootDirectory: root });
    await bridge.register({ entryPath: "pages/index.html", assets: [] });

    expect(bridge.address()).toMatchObject({ address: "127.0.0.1", family: "IPv4" });
    expect(bridge.address()?.port).toBeGreaterThan(0);

    await bridge.close();
  });

  it("resolves a callback once per submission and keeps duplicates idempotent", async () => {
    const root = await fixture();
    const bridge = createWorkerTuiPageBridge({ interactionId: "interaction_5", rootDirectory: root });
    await bridge.register({ entryPath: "pages/index.html", assets: [] });

    const waiting = bridge.waitForCallback();
    const first: WorkerPageCallback = {
      submissionId: "submission_1",
      answers: { decision: ["approve"] },
      body: "approved",
      occurredAt: new Date("2026-10-08T00:00:00.000Z"),
    };
    expect(bridge.deliverCallback(first)).toEqual({ accepted: true, duplicate: false });
    await expect(waiting).resolves.toEqual(first);
    expect(bridge.deliverCallback(first)).toEqual({ accepted: true, duplicate: true });
    await expect(bridge.waitForCallback()).resolves.toEqual(first);

    await bridge.close();
  });

  it("does not reveal page bodies in metadata returned by the bridge", async () => {
    const root = await fixture();
    const bridge = createWorkerTuiPageBridge({ interactionId: "interaction_6", rootDirectory: root });
    const registration = await bridge.register({ entryPath: "pages/index.html", assets: [] });

    expect(JSON.stringify(registration)).not.toContain("review");
    expect(JSON.stringify(bridge.address())).not.toContain("review");

    await bridge.close();
  });
});
