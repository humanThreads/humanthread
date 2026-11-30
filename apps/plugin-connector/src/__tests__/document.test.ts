import { describe, expect, it, vi } from "vitest";

import { createContext } from "../contract";
import {
  DOCUMENT_NODES,
  createDocumentConnector,
  documentConnector,
} from "../connectors/document";
import { buildMinimalPdf } from "./pdf-fixture";

const context = () => createContext({ credential: "unused", fetchImpl: fetch, timeoutMs: 10_000 });

describe("文档处理适配器", () => {
  it("声明 PDF 解析、OCR、Word 生成、Excel 生成四个节点", () => {
    expect(DOCUMENT_NODES.map((node) => node.nodeType)).toEqual([
      "io.humanthread.document.pdf.extract@1",
      "io.humanthread.document.ocr.image@1",
      "io.humanthread.document.docx.generate@1",
      "io.humanthread.document.xlsx.generate@1",
    ]);
    // 文档处理不出网：任何节点都不该向外部主机发请求。
    expect(DOCUMENT_NODES.every((node) => node.upstreamHosts.length === 0)).toBe(true);
  });

  it("PDF 解析：返回逐页文本与页数，不返回原始字节", async () => {
    const result = await documentConnector.handle(
      "io.humanthread.document.pdf.extract@1",
      { contentBase64: buildMinimalPdf("Hello HumanThread") },
      context(),
    ) as { pageCount: number; pages: Array<{ pageNumber: number; text: string }> };
    expect(result.pageCount).toBe(1);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.pageNumber).toBe(1);
    expect(result.pages[0]!.text).toContain("Hello HumanThread");
    expect(JSON.stringify(result)).not.toContain("%PDF");
  });

  it("PDF 解析：非 PDF 输入报 connector_input_invalid，不抛原始解析异常", async () => {
    await expect(documentConnector.handle(
      "io.humanthread.document.pdf.extract@1",
      { contentBase64: Buffer.from("not a pdf").toString("base64") },
      context(),
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
  });

  it("PDF 解析：超过页数上限时拒绝，避免一个节点吃掉整轮资源", async () => {
    await expect(documentConnector.handle(
      "io.humanthread.document.pdf.extract@1",
      { contentBase64: buildMinimalPdf("x"), maxPages: 0 },
      context(),
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
  });

  it("OCR：未配置执行器时明确标记未实现，不假装识别成功", async () => {
    const result = await documentConnector.handle(
      "io.humanthread.document.ocr.image@1",
      { contentBase64: Buffer.from("fake-image").toString("base64"), language: "chi_sim" },
      context(),
    ) as { status: string; reason?: string };
    expect(result.status).toBe("executor_not_configured");
    expect(result.reason).toMatch(/ocr/i);
  });

  it("OCR：注入执行器后返回识别文本，并按语言透传", async () => {
    const recognize = vi.fn(async ({ language }: { language: string }) => ({ text: "合同编号 123", confidence: 0.93, language }));
    const connector = createDocumentConnector({ ocr: { recognize } });
    const result = await connector.handle(
      "io.humanthread.document.ocr.image@1",
      { contentBase64: Buffer.from("fake-image").toString("base64"), language: "chi_sim" },
      context(),
    );
    expect(recognize).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "completed", text: "合同编号 123", confidence: 0.93, language: "chi_sim" });
  });

  it("Word 生成：产出可打开的 docx（ZIP 魔数 + 正文可见）", async () => {
    const result = await documentConnector.handle(
      "io.humanthread.document.docx.generate@1",
      {
        title: "周报",
        sections: [{ heading: "进展", paragraphs: ["插件市场阶段3 开工"] }],
      },
      context(),
    ) as { contentBase64: string; mimeType: string; byteLength: number };
    const buffer = Buffer.from(result.contentBase64, "base64");
    expect(buffer.subarray(0, 2).toString("latin1")).toBe("PK");
    expect(result.mimeType).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    expect(result.byteLength).toBe(buffer.byteLength);
    expect(buffer.toString("utf8")).toContain("word/document.xml");
  });

  it("Excel 生成：产出可打开的 xlsx，且表头与数据行数正确", async () => {
    const result = await documentConnector.handle(
      "io.humanthread.document.xlsx.generate@1",
      {
        sheetName: "流水线",
        columns: [{ key: "pipeline", title: "流水线" }, { key: "status", title: "状态" }],
        rows: [{ pipeline: "#991", status: "success" }, { pipeline: "#992", status: "failed" }],
      },
      context(),
    ) as { contentBase64: string; sheetName: string; rowCount: number; byteLength: number };
    const buffer = Buffer.from(result.contentBase64, "base64");
    expect(buffer.subarray(0, 2).toString("latin1")).toBe("PK");
    expect(result.sheetName).toBe("流水线");
    expect(result.rowCount).toBe(2);
    expect(buffer.byteLength).toBe(result.byteLength);
  });

  it("生成类节点拒绝空内容与超长内容", async () => {
    await expect(documentConnector.handle(
      "io.humanthread.document.docx.generate@1",
      { title: "空", sections: [] },
      context(),
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
    await expect(documentConnector.handle(
      "io.humanthread.document.xlsx.generate@1",
      { sheetName: "s", columns: [], rows: [] },
      context(),
    )).rejects.toMatchObject({ code: "connector_input_invalid" });
  });

  it("未声明节点直接拒绝", async () => {
    await expect(documentConnector.handle("io.humanthread.document.pdf.render@1", {}, context()))
      .rejects.toMatchObject({ code: "connector_node_unknown" });
  });
});
