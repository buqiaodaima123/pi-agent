import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const path = resolve("work/tokenizers/deepseek-v4.json");
const sha256 = "8f9f37ca37fdc4f5fd36d5cf4d3b0e8392edb4e894fd10cc0d70b4957c8633cf";
const digest = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");
const existing = await readFile(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return null;
});
if (existing === null || digest(existing) !== sha256) {
  const url = "https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash/resolve/725cbc117a345cec966538cd7f16e909fe304fcb/tokenizer.json";
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error("下载 DeepSeek tokenizer 失败，HTTP " + response.status);
  const content = new Uint8Array(await response.arrayBuffer());
  if (digest(content) !== sha256) throw new Error("DeepSeek tokenizer SHA-256 校验失败");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}
console.log("DeepSeek V4 tokenizer 已校验：" + path);
