import { describe, expect, it } from "vitest";

import {
  renderWorkerPageNotice,
  workerPageBootstrapScript,
  withWorkerPageBootstrap,
} from "./page-bootstrap";

const INTERACTION_ID = "a".repeat(32);
const PUBLIC_PATH = `/loop-interactions/${INTERACTION_ID}`;

describe("worker page bootstrap", () => {
  it("serves the Worker markup as the document and only injects the origin base", () => {
    const html = "<!doctype html><html><head><title>页面交互联调确认</title><link rel=\"stylesheet\" href=\"style.css\"></head><body><form id=\"f\"></form></body></html>";

    const output = withWorkerPageBootstrap(html, { interactionId: INTERACTION_ID, publicPath: PUBLIC_PATH });

    // 平台不再套壳：Worker 的 markup 原样成为文档，只补一个让相对资源留在
    // 代理路径下的 <base>，以及把 postMessage 合约接到平台提交接口的脚本。
    expect(output).toContain("<title>页面交互联调确认</title>");
    expect(output).toContain(`<base href="${PUBLIC_PATH}/">`);
    expect(output.indexOf("<base")).toBeLessThan(output.indexOf("style.css"));
    expect(output).toContain("humanthread:page-submit");
    expect(output).toContain("humanthread:page-answers");
    expect(output).toContain(`/api/loop-interactions/${INTERACTION_ID}/submissions`);
    expect(output).not.toContain("<iframe");
  });

  it("keeps an existing head and body intact when the page is a fragment", () => {
    const output = withWorkerPageBootstrap("<p>只提交一个结论</p>", { interactionId: INTERACTION_ID, publicPath: PUBLIC_PATH });

    expect(output).toContain("<p>只提交一个结论</p>");
    expect(output).toContain(`<base href="${PUBLIC_PATH}/">`);
    expect(output.trimEnd().endsWith("</body></html>")).toBe(true);
  });

  it("shows the submission result on the page instead of in a shell", () => {
    const script = workerPageBootstrapScript({ interactionId: INTERACTION_ID, publicPath: PUBLIC_PATH });

    expect(script).toContain("提交失败");
    expect(script).toContain("已提交");
  });

  it("renders a self-contained notice page for terminal and unavailable states", () => {
    const page = renderWorkerPageNotice({ title: "执行已失效", message: "正在重新执行" });

    expect(page.startsWith("<!doctype html>")).toBe(true);
    expect(page).toContain("执行已失效");
    expect(page).toContain("正在重新执行");
    expect(page).toContain('charset="utf-8"');
  });
});
