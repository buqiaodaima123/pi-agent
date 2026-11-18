import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** G5 打分：读取最新 jsonl，按方法聚合准确率、成本、耗时。 */
const rootDir = process.cwd();
const dir = join(rootDir, "bench/results");
const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
if (files.length === 0) {
  console.error("没有结果文件");
  process.exit(1);
}
const target = process.argv[2] ?? files[files.length - 1]!;
const records = readFileSync(join(dir, target), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));

interface Record {
  method: string;
  case: string;
  repeat: number;
  status: string;
  match: boolean;
  verdict: string | null;
  mechanism: string | null;
  expected: { verdict: string; mechanism: string | null };
  usage: { tokens?: { cost?: number } } | null;
  durationMs: number;
}

const byMethod = new Map<string, Record[]>();
for (const r of records as Record[]) {
  const list = byMethod.get(r.method) ?? [];
  list.push(r);
  byMethod.set(r.method, list);
}

const rows: string[] = ["| 方法 | 样本 | 命中 | 准确率 | 平均成本 | 平均耗时 |", "|---|---|---|---|---|---|"];
for (const [method, list] of [...byMethod.entries()].sort()) {
  const total = list.length;
  const hits = list.filter((r) => r.match).length;
  const cost = list.reduce((sum, r) => sum + (r.usage?.tokens?.cost ?? 0), 0) / Math.max(total, 1);
  const duration = list.reduce((sum, r) => sum + r.durationMs, 0) / Math.max(total, 1) / 1000;
  rows.push("| " + method + " | " + total + " | " + hits + " | " + (total === 0 ? "-" : ((hits / total) * 100).toFixed(1) + "%") + " | $" + cost.toFixed(4) + " | " + duration.toFixed(0) + "s |");
}

const detail: string[] = ["", "| 案例 | 方法 | 期望 | 实际 | 命中 |", "|---|---|---|---|---|"];
for (const r of (records as Record[]).sort((a, b) => a.case.localeCompare(b.case) || a.method.localeCompare(b.method))) {
  const expected = r.expected === undefined ? "（准备失败）" : r.expected.verdict + (r.expected.mechanism === null ? "" : "/" + r.expected.mechanism);
  detail.push("| " + r.case + " | " + r.method + " | " + expected + " | " + (r.verdict ?? r.status) + (r.mechanism === null || r.mechanism === undefined ? "" : "/" + r.mechanism) + " | " + (r.match ? "✅" : "❌") + " |");
}

const report = ["# G5 评测报告", "", "数据源：`" + target + "`", "", ...rows, ...detail].join("\n") + "\n";
mkdirSync(join(rootDir, "bench/reports"), { recursive: true });
const out = join(rootDir, "bench/reports", target.replace(/\.jsonl$/, ".md"));
writeFileSync(out, report, "utf8");
console.log(report);
console.log("report:", out);
