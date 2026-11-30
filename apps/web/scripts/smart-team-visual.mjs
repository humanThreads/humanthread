import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { createSmartTeamTemplateDraft, listSmartTeamTemplates } from "@humanthread/orchestration-core";
import { buildSmartTeamVisualRun } from "./smart-team-visual-run.mjs";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const viteRequire = createRequire(require.resolve("vitest/package.json"));
const { createServer } = await import(pathToFileURL(viteRequire.resolve("vite")).href);
const prototypeDirectory = process.env.SMART_TEAM_REFERENCE_DIRECTORY;
const outputDirectory = process.argv[2];
const supported = ["03", "04", "05", "06", "07", "08", "09"];
const pages = (process.env.SMART_TEAM_VISUAL_PAGES ?? supported.join(",")).split(",");
if (!prototypeDirectory || !outputDirectory || pages.some((page) => !supported.includes(page))) {
  throw new Error(`Set SMART_TEAM_REFERENCE_DIRECTORY and pass a separate output directory; supported pages: ${supported.join(",")}`);
}
const output = resolve(outputDirectory);
const reference = resolve(prototypeDirectory);
if (output === reference || output.startsWith(`${reference}/`) || reference.startsWith(`${output}/`)) throw new Error("Output must be separate from the reference directory");
await mkdir(output, { recursive: true });
const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>*{box-sizing:border-box}html,body,#root{margin:0;width:100%;height:100%}button,input,select,textarea{font:inherit}button{color:inherit}</style></head><body><div id="root"></div><script type="module" src="/scripts/smart-team-visual-fixture.tsx"></script></body></html>';
const fixtures = JSON.stringify({ templates: listSmartTeamTemplates().map((summary) => ({ summary, definition: createSmartTeamTemplateDraft(summary.id) })), run: buildSmartTeamVisualRun(), workbenchRuns: ["acceptance", "approval", "parallel", "testing", "blocked", "accepted"].map(buildSmartTeamVisualRun) });
const server = await createServer({
  configFile: false, root: workspace, cacheDir: "node_modules/.cache/smart-team-visual", mode: "production", appType: "custom",
  esbuild: { jsx: "automatic" },
  optimizeDeps: { entries: ["scripts/smart-team-visual-fixture.tsx"] },
  server: { host: "127.0.0.1", port: 0, hmr: false },
  plugins: [{
    name: "smart-team-visual-fixture",
    enforce: "pre",
    resolveId(id) { return id === "next/link" || id === "next/navigation" ? `\0visual:${id}` : undefined; },
    load(id) {
      if (id === "\0visual:next/link") return "import {createElement} from 'react'; export default function Link(props) { return createElement('a', props); }";
      if (id === "\0visual:next/navigation") return "export function useRouter() {return {push(path) {location.assign(path);},refresh() {location.reload();},replace(path){location.replace(path);},back(){history.back();}};}";
    },
    configureServer(vite) {
      vite.middlewares.use(async (request, response, next) => {
        if (request.url === "/visual-template-data") {
          response.setHeader("content-type", "application/json; charset=utf-8");
          return response.end(fixtures);
        }
        if (!request.url?.startsWith("/?")) return next();
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end(await vite.transformIndexHtml(request.url, html));
      });
    },
  }],
});
let browser;
try {
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("Visual fixture did not bind a local port");
  const base = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2,
    locale: "zh-CN", timezoneId: "Asia/Shanghai", colorScheme: "light", reducedMotion: "reduce" });
  await context.route("**/*", (route) => route.request().url().startsWith(`${base}/`) ? route.continue() : route.abort());
  const page = await context.newPage();
  const report = { browser: browser.version(), viewport: "1440x900 / DPR 2", pages: [] };
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const id of pages) {
    const original = await readFile(join(reference, `${id}.png`));
    await page.goto(`${base}/?screen=${id}`);
    await page.locator(`[data-visual-ready="${id}"] > *`).first().waitFor({ timeout: 7_000 }).catch((error) => {
      if (errors.length) throw new Error(errors.join("\n"));
      throw error;
    });
    if (id === "05") await page.getByRole("button", { name: "收起编辑" }).click();
    if (id === "04") {
      if (!await page.getByText("执行器未配置或尚未就绪", { exact: true }).count()) throw new Error("未配置执行器被设计器标为可用");
      if (await page.getByText("已绑定就绪成员", { exact: true }).count()) throw new Error("未就绪执行器显示为已就绪");
      const selectedPeople = page.getByRole("region", { name: "成员与角色" }).locator('button[data-selected="true"]');
      if (await selectedPeople.count() > 1) throw new Error("单个工序选择使共享角色多个成员同时高亮");
    }
    if (id === "05") {
      if (!await page.getByText("未就绪", { exact: true }).count()) throw new Error("未就绪团队被派发视图标为可用");
      if (!await page.getByRole("button", { name: /派发给 SaaS 研发团队/ }).isDisabled()) throw new Error("未就绪团队可以派发");
    }
    if (id === "06") {
      const shortLabels = page.locator('[data-flow-short-label]');
      if (!await shortLabels.count()) throw new Error("短工序仍没有独立标签");
      const clippedOrOverlapping = await shortLabels.evaluateAll((labels) => labels.some((label) => {
        const rect = label.getBoundingClientRect();
        const link = label.closest('[data-flow-step]');
        const track = link.parentElement;
        const bounds = track.getBoundingClientRect();
        const overlaps = (other) => rect.left < other.right && rect.right > other.left && rect.top < other.bottom && rect.bottom > other.top;
        return label.scrollWidth > label.clientWidth || rect.left < bounds.left || rect.right > bounds.right ||
          [...track.querySelectorAll('[data-flow-step]')].some((other) => other !== link &&
            (overlaps(other.getBoundingClientRect()) || (other.querySelector('[data-flow-short-label]') && overlaps(other.querySelector('[data-flow-short-label]').getBoundingClientRect()))));
      }));
      if (clippedOrOverlapping) throw new Error("短工序标签被截断或遮住同泳道项");
    }
    if (id === "09") {
      await page.getByRole("combobox", { name: "执行配置" }).selectOption({ label: "开发 · C3（未就绪）" });
      if (!await page.getByText("未就绪", { exact: true }).count()) throw new Error("未就绪执行器被视觉夹具标为可用");
      if (!await page.getByRole("button", { name: "添加可用成员", exact: true }).isDisabled()) throw new Error("未就绪执行器可以加入团队");
    }
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    if (errors.length) throw new Error(errors.join("\n"));
    const current = await page.screenshot({ animations: "disabled", caret: "hide", scale: "device" });
    await writeFile(join(output, `product-${id}.png`), current);
    const diff = await page.evaluate(async ([expected, actual]) => {
      async function pixels(encoded) {
        const image = new Image();
        image.src = `data:image/png;base64,${encoded}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width; canvas.height = image.height;
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, canvas.width, canvas.height);
      }
      const [a, b] = await Promise.all([pixels(expected), pixels(actual)]);
      if (a.width !== b.width || a.height !== b.height) throw new Error("Viewport size differs from reference");
      const canvas = document.createElement("canvas");
      canvas.width = a.width; canvas.height = a.height;
      const context = canvas.getContext("2d");
      const heat = context.createImageData(a.width, a.height);
      let pixelsChanged = 0;
      for (let i = 0; i < a.data.length; i += 4) {
        const changed = Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2])) >= 12;
        if (changed) pixelsChanged++;
        heat.data[i] = changed ? 210 : Math.round(b.data[i] * .22 + 190);
        heat.data[i + 1] = changed ? 30 : Math.round(b.data[i + 1] * .22 + 190);
        heat.data[i + 2] = changed ? 75 : Math.round(b.data[i + 2] * .22 + 190);
        heat.data[i + 3] = 255;
      }
      context.putImageData(heat, 0, 0);
      return { width: a.width, height: a.height, pixelsChanged, heatmap: canvas.toDataURL().slice("data:image/png;base64,".length) };
    }, [original.toString("base64"), current.toString("base64")]);
    await writeFile(join(output, `diff-${id}.png`), Buffer.from(diff.heatmap, "base64"));
    report.pages.push({ id, width: diff.width, height: diff.height, pixelsChanged: diff.pixelsChanged,
      percent: +(100 * diff.pixelsChanged / (diff.width * diff.height)).toFixed(2), decision: "requires_manual_review" });
  }
  const reportFile = join(output, "comparison.json");
  await mkdir(dirname(reportFile), { recursive: true });
  await writeFile(reportFile, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
