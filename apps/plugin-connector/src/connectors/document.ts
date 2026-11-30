import { z } from "zod";

import {
  ConnectorError,
  findNode,
  type Connector,
  type ConnectorContext,
  type ConnectorNodeDefinition,
} from "../contract";

/**
 * 文档处理适配器：PDF 解析、OCR、Word/Excel 生成。
 *
 * 与另外三个连接器的关键差异：**不出网**。所有处理在进程内完成，
 * 因此 upstreamHosts 为空——文档内容（可能含合同、身份证）绝不外发。
 *
 * OCR 依赖外部执行器。未注入执行器时返回 `executor_not_configured`，
 * 如实标记未实现，而不是返回空文本冒充「识别成功」。
 */

const PDF_EXTRACT = "io.humanthread.document.pdf.extract@1";
const OCR_IMAGE = "io.humanthread.document.ocr.image@1";
const DOCX_GENERATE = "io.humanthread.document.docx.generate@1";
const XLSX_GENERATE = "io.humanthread.document.xlsx.generate@1";

export const DOCUMENT_NODES: ReadonlyArray<ConnectorNodeDefinition> = [
  { nodeType: PDF_EXTRACT, upstreamHosts: [], timeoutMs: 45_000 },
  { nodeType: OCR_IMAGE, upstreamHosts: [], timeoutMs: 45_000 },
  { nodeType: DOCX_GENERATE, upstreamHosts: [], timeoutMs: 30_000 },
  { nodeType: XLSX_GENERATE, upstreamHosts: [], timeoutMs: 30_000 },
];

/** 单个 PDF 最多解析的页数：防止超大文档占满节点预算。 */
const MAX_PDF_PAGES = 500;
/** 单次生成请求允许的最大段落/行数。 */
const MAX_BLOCKS = 5_000;

const pdfExtractInput = z.object({
  contentBase64: z.string().min(1).max(40 * 1024 * 1024),
  maxPages: z.number().int().min(1).max(MAX_PDF_PAGES).optional(),
}).strict();

const ocrImageInput = z.object({
  contentBase64: z.string().min(1).max(20 * 1024 * 1024),
  language: z.string().trim().min(2).max(32).optional(),
}).strict();

const docxGenerateInput = z.object({
  title: z.string().trim().min(1).max(200),
  sections: z.array(z.object({
    heading: z.string().trim().max(200).optional(),
    paragraphs: z.array(z.string().max(20_000)).max(MAX_BLOCKS),
  }).strict()).min(1).max(200),
}).strict();

const xlsxGenerateInput = z.object({
  sheetName: z.string().trim().min(1).max(31),
  columns: z.array(z.object({
    key: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(200),
  }).strict()).min(1).max(100),
  rows: z.array(z.record(z.string(), z.unknown())).max(MAX_BLOCKS),
}).strict();

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ConnectorError("connector_input_invalid", parsed.error.issues[0]?.message ?? "invalid input");
  }
  return parsed.data;
}

/** OCR 执行器接口：由部署方注入真实实现（PaddleOCR / 云 OCR / 本地模型）。 */
export interface OcrExecutor {
  recognize(input: { image: Buffer; language?: string }): Promise<{ text: string; confidence?: number }>;
}

export interface DocumentConnector extends Connector {
  readonly id: "document";
}

export function createDocumentConnector(
  options: { ocr?: OcrExecutor } = {},
): DocumentConnector {
  const ocr = options.ocr;

  const extractPdf = async (input: z.infer<typeof pdfExtractInput>, context: ConnectorContext) => {
    const content = Buffer.from(input.contentBase64, "base64");
    // 先做魔数检查：非 PDF 进来时给稳定错误码，不用等解析器抛内部异常。
    if (!content.subarray(0, 5).toString("latin1").startsWith("%PDF-")) {
      throw new ConnectorError("connector_input_invalid", "content is not a PDF document");
    }
    const limit = input.maxPages ?? MAX_PDF_PAGES;
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    // 清理必须走 loadingTask：PDFDocumentProxy 本身没有 destroy()。
    const loadingTask = pdfjs.getDocument({
      // pdfjs 会接管（并可能在 worker 里 detach）传入的 buffer，这里给它独立副本。
      data: new Uint8Array(content),
      useWorkerFetch: false,
      disableFontFace: true,
      verbosity: 0,
    });
    try {
      const document = await loadingTask.promise;
      const pageCount = document.numPages;
      const pages: Array<{ pageNumber: number; text: string }> = [];
      for (let pageNumber = 1; pageNumber <= Math.min(pageCount, limit); pageNumber += 1) {
        const page = await document.getPage(pageNumber);
        const textContent = await page.getTextContent();
        const text = textContent.items
          .map((item) => ("str" in item ? item.str : ""))
          .join(" ")
          .replace(/\s+/gu, " ")
          .trim();
        pages.push({ pageNumber, text });
        page.cleanup();
      }
      return { pageCount, extractedPages: pages.length, truncated: pageCount > limit, pages };
    } finally {
      await loadingTask.destroy().catch(() => undefined);
      void context;
    }
  };

  const recognizeImage = async (input: z.infer<typeof ocrImageInput>) => {
    if (!ocr) {
      // 未配置执行器必须显式标记，不能返回空文本让调用方以为识别成功。
      return {
        status: "executor_not_configured" as const,
        reason: "no ocr executor is configured on this connector deployment",
      };
    }
    const image = Buffer.from(input.contentBase64, "base64");
    if (image.byteLength === 0) {
      throw new ConnectorError("connector_input_invalid", "image content is empty");
    }
    const result = await ocr.recognize({
      image,
      ...(input.language === undefined ? {} : { language: input.language }),
    });
    return {
      status: "completed" as const,
      text: result.text,
      ...(result.confidence === undefined ? {} : { confidence: result.confidence }),
      ...(input.language === undefined ? {} : { language: input.language }),
    };
  };

  const generateDocx = async (input: z.infer<typeof docxGenerateInput>) => {
    const totalParagraphs = input.sections.reduce((sum, section) => sum + section.paragraphs.length, 0);
    if (totalParagraphs === 0) {
      throw new ConnectorError("connector_input_invalid", "docx requires at least one non-empty section");
    }
    const { Document, HeadingLevel, Packer, Paragraph, TextRun } = await import("docx");
    const children = [new Paragraph({ text: input.title, heading: HeadingLevel.TITLE })];
    for (const section of input.sections) {
      if (section.heading) {
        children.push(new Paragraph({ text: section.heading, heading: HeadingLevel.HEADING_1 }));
      }
      for (const paragraph of section.paragraphs) {
        children.push(new Paragraph({ children: [new TextRun({ text: paragraph })] }));
      }
    }
    const document = new Document({ sections: [{ children }] });
    const buffer = await Packer.toBuffer(document);
    return {
      contentBase64: Buffer.from(buffer).toString("base64"),
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      byteLength: buffer.byteLength,
    };
  };

  const generateXlsx = async (input: z.infer<typeof xlsxGenerateInput>) => {
    const keys = input.columns.map((column) => column.key);
    if (new Set(keys).size !== keys.length) {
      throw new ConnectorError("connector_input_invalid", "xlsx column keys must be unique");
    }
    const { default: ExcelJS } = await import("exceljs");
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(input.sheetName);
    sheet.columns = input.columns.map((column) => ({ header: column.title, key: column.key, width: 24 }));
    for (const row of input.rows) {
      // 只写入声明过的列：未声明字段不进表格，避免把上游对象的内部字段带出去。
      sheet.addRow(Object.fromEntries(keys.map((key) => [key, row[key] ?? null])));
    }
    const buffer = await workbook.xlsx.writeBuffer();
    const bytes = Buffer.from(buffer);
    return {
      contentBase64: bytes.toString("base64"),
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sheetName: input.sheetName,
      rowCount: input.rows.length,
      byteLength: bytes.byteLength,
    };
  };

  return {
    id: "document",
    nodes: DOCUMENT_NODES,
    async handle(nodeType, input, context) {
      findNode(this, nodeType);
      switch (nodeType) {
        case PDF_EXTRACT:
          return extractPdf(parseInput(pdfExtractInput, input), context);
        case OCR_IMAGE:
          return recognizeImage(parseInput(ocrImageInput, input));
        case DOCX_GENERATE:
          return generateDocx(parseInput(docxGenerateInput, input));
        case XLSX_GENERATE:
          return generateXlsx(parseInput(xlsxGenerateInput, input));
        default:
          throw new ConnectorError("connector_node_unknown", "this connector does not provide the requested node type");
      }
    },
  };
}

export const documentConnector = createDocumentConnector();
