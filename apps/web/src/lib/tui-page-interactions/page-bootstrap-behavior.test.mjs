import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withWorkerPageBootstrap } from "./page-bootstrap";

const windows = [];
afterEach(() => { for (const dom of windows.splice(0)) dom.window.close(); });
function page(fetch) {
  const dom = new JSDOM(withWorkerPageBootstrap("<h1>章节审阅</h1>", { interactionId: "a".repeat(32), publicPath: "/loop-interactions/" + "a".repeat(32) }), { url: "https://example.com/loop-interactions/" + "a".repeat(32), runScripts: "outside-only" });
  windows.push(dom);
  dom.window.fetch = fetch;
  dom.window.eval(dom.window.document.querySelector("script").textContent);
  return dom.window;
}
describe("审阅页直接提交", () => {
  it("lets the reader submit a decision on the review document and blocks duplicate sends", async () => {
    const requests = [];
    const win = page(vi.fn(async (url, init) => {
      requests.push({ url: String(url), payload: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true, result: { status: "pending_delivery" } });
    }));
    const input = win.document.querySelector("[aria-label='审阅意见']");
    expect(input).not.toBeNull();
    input.value = "确认 JT100033 CH-001";
    win.document.querySelector("button[type=submit]").click();
    await vi.waitFor(() => expect(win.document.querySelector("[role=status]").textContent).toContain("等待 Worker 接收"));
    expect(requests).toEqual([{ url: "/api/loop-interactions/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/submissions", payload: { submissionId: expect.any(String), body: "确认 JT100033 CH-001", answers: {} } }]);
    expect(win.document.querySelector("button[type=submit]").disabled).toBe(true);
  });

  it("retains the decision after network failure and retries with the same submission identity", async () => {
    const ids = [];
    const win = page(vi.fn(async (_url, init) => {
      ids.push(JSON.parse(String(init?.body)).submissionId);
      if (ids.length === 1) throw new Error("offline");
      return Response.json({ ok: true, result: { status: "pending_delivery" } });
    }));
    const input = win.document.querySelector("[aria-label='审阅意见']");
    expect(input).not.toBeNull();
    input.value = "修改 JT100033 CH-001：调整结尾";
    const button = win.document.querySelector("button[type=submit]");
    button.click();
    await vi.waitFor(() => expect(win.document.querySelector("[role=status]").textContent).toContain("提交失败"));
    expect(input.value).toBe("修改 JT100033 CH-001：调整结尾");
    button.click();
    await vi.waitFor(() => expect(win.document.querySelector("[role=status]").textContent).toContain("等待 Worker 接收"));
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it("does not add another reply form when a custom page implements submission", () => {
    const dom = new JSDOM(withWorkerPageBootstrap('<h1>自定义表单</h1><script>window.postMessage({type:"humanthread:page-submit"},"*")</script>', { interactionId: "a".repeat(32), publicPath: "/loop-interactions/" + "a".repeat(32) }));
    windows.push(dom);
    expect(dom.window.document.querySelector("#humanthread-review-submission")).toBeNull();
    expect(dom.window.document.querySelector("h1").textContent).toBe("自定义表单");
  });

  it("keeps a reloaded pending page locked without sending another callback", () => {
    const dom = new JSDOM(withWorkerPageBootstrap("<h1>审阅</h1>", { interactionId: "a".repeat(32), publicPath: "/loop-interactions/" + "a".repeat(32), submissionPending: true }), { runScripts: "outside-only", url: "https://example.com" });
    windows.push(dom);
    dom.window.eval(dom.window.document.querySelector("script").textContent);
    expect(dom.window.document.querySelector("button[type=submit]").disabled).toBe(true);
    expect(dom.window.document.querySelector("[role=status]").textContent).toContain("等待 Worker 接收");
  });

  it("binds browser submissions to the rendered review round", async () => {
    const calls=[];
    const dom=new JSDOM(withWorkerPageBootstrap('<h1>新版规划</h1>', {interactionId: "a".repeat(32), publicPath: "/loop-interactions/"+"a".repeat(32), reviewCommandId: "plan-hash-2"}), {runScripts: "outside-only", url: "https://example.com"});
    windows.push(dom);
    dom.window.fetch=vi.fn(async (_url, init)=>{calls.push(JSON.parse(init.body));return Response.json({ok:false,errorCode:"interaction_revision_changed"},{status:400});});
    dom.window.eval(dom.window.document.querySelector("script").textContent);
    dom.window.dispatchEvent(new dom.window.MessageEvent("message", {source:dom.window,data:{type:"humanthread:page-submit",answers:{decision:["confirm"]},body:"确认"}}));
    await vi.waitFor(()=>expect(dom.window.document.querySelector("[role=status]").textContent).toContain("规划已更新"));
    expect(calls[0].reviewCommandId).toBe("plan-hash-2");
    expect(dom.window.document.querySelector("button").disabled).toBe(true);
  });

  it("keeps the documented custom-page callback and body working", async () => {
    const payloads = [];
    const win = page(vi.fn(async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, result: { status: "submitted" } });
    }));
    win.dispatchEvent(new win.MessageEvent("message", { source: win, data: { type: "humanthread:page-submit", answers: { approved: ["yes"] }, body: "已核对" } }));
    await vi.waitFor(() => expect(payloads).toHaveLength(1));
    expect(payloads[0]).toEqual({ submissionId: expect.any(String), answers: { approved: ["yes"] }, body: "已核对" });
  });
});
