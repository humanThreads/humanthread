import { copyFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function buildVideoTrimPlugin({
  root = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  source = "src/index.js",
  output = "dist/index.js",
} = {}) {
  const projectRoot = resolve(root);
  const sourcePath = resolve(projectRoot, source);
  const outputPath = resolve(projectRoot, output);
  if (sourcePath === outputPath) throw new Error("plugin_source_and_output_must_differ");

  await mkdir(dirname(outputPath), { recursive: true });
  await copyFile(sourcePath, outputPath);

  return { sourcePath, outputPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildVideoTrimPlugin();
}
