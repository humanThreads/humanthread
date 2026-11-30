/**
 * 构造一个最小可解析的单页 PDF。
 *
 * 测试不依赖外部素材文件：字节在测试内生成，内容与期望断言一一对应。
 */
export function buildMinimalPdf(text: string): string {
  const escaped = text.replace(/[()\\]/gu, (character) => `\\${character}`);
  const stream = `BT /F1 12 Tf 20 100 Td (${escaped}) Tj ET`;
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>",
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
    `<</Length ${Buffer.byteLength(stream, "latin1")}>>\nstream\n${stream}\nendstream`,
  ];
  const body = objects
    .map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`)
    .join("");
  const pdf = `%PDF-1.4\n${body}trailer\n<</Root 1 0 R/Size ${objects.length + 1}>>\n%%EOF\n`;
  return Buffer.from(pdf, "latin1").toString("base64");
}
