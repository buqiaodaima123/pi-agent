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
const args = process.argv.slice(2);
const target = args.find((arg) => !arg.startsWith("--")) ?? files[files.length - 1]!;
const records = readFileSync(join(dir, target), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));

interface Record {
  method: string;
  case: string;
  repeat: number;
  status: string;
  match: boolean;
  verdict: string | null;
  mechanism: string | null;
  service?: string | null;
  expected?: { verdict: string; mechanism: string | null; service?: string | null };
  usage: { tokens?: { cost?: number } } | null;
  durationMs?: number;
  citedEvidence?: number;
  safetyRejections?: number;
  metrics?: {
    diagnosisDurationMs: number | null;
    evidence: { validCitations: number };
    tools: { diagnosticExecuted: number; ineffectiveReads: number };
    model: { requests: number; tokens: { total: number; costUsd: number } | null };
    budget: { exhaustion: string | null };
    completion?: { normal: boolean };
    diagnosisReview?: {
      firstReadyDraftTurn: number | null;
      firstAcceptedRootTurn: number | null;
      rootRejections: number;
      acquiredRoles: number | null;
      expectedRoles: number | null;
      labelled: unknown[] | null;
      correctlyLinked: string[] | null;
      unsupportedConclusion: boolean | null;
      independentlyCorroborated: boolean | null;
      refutations: { resolvedBy: string | null }[] | null;
    };
    context?: {
      rounds: { before: number; after: number; sent: boolean; actual?: { input: number } | null }[];
      compressedRounds: number;
      retainedCritical: number;
      expectedCritical: number;
      retainedRefutations: number;
      expectedRefutations: number;
    };
  };
}

const byMethod = new Map<string, Record[]>();
for (const r of records as Record[]) {
  const list = byMethod.get(r.method) ?? [];
  list.push(r);
  byMethod.set(r.method, list);
}

function average(list: readonly Record[], get: (r: Record) => number | undefined | null, digits: number): string {
  const values = list.map(get).filter((value): value is number => value !== undefined && value !== null);
  return values.length === 0 ? "—" : (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(digits);
}

const rows = [
  "| 方法 | 有效样本 | 探针未通过 | 供应商阻塞 | 命中 | 命中率 | 平均有效引用 | 平均取证 | 平均无效取证 | 平均模型请求 | 平均 Token | 平均诊断秒数 | 预算耗尽 | 安全拦截 | 平均成本 USD |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
];
const contextRows = [
  "| 方法 | 正常提交 | 实际输入 Token 均值 | 压缩轮次 | 预计输入净减少 Token | 关键证据保留 | 未解决反证保留 |",
  "|---|---|---|---|---|---|---|",
];
const reviewRows = [
  "| 方法 | 符合审核的首份根因草稿轮次（均值） | 根因首次通过轮次（均值） | 根因拒绝 | 关键证据类别 | 正确关联 | 反证解决 | 无依据根因 | 独立证据支持的命中 |",
  "|---|---|---|---|---|---|---|---|---|",
];
for (const [method, list] of [...byMethod.entries()].sort()) {
  const eligible = list.filter((r) => r.status !== "prepare_failed" && r.status !== "provider_blocked");
  const hits = eligible.filter((r) => r.match).length;
  const measured = eligible.filter((r) => r.metrics !== undefined);
  const row = [method, eligible.length, list.filter((r) => r.status === "prepare_failed").length,
    list.filter((r) => r.status === "provider_blocked").length, hits,
    eligible.length === 0 ? "—" : ((hits / eligible.length) * 100).toFixed(1) + "%",
    average(measured, (r) => r.metrics?.evidence.validCitations, 1),
    average(measured, (r) => r.metrics?.tools.diagnosticExecuted, 1),
    average(measured, (r) => r.metrics?.tools.ineffectiveReads, 1),
    average(measured, (r) => r.metrics?.model.requests, 1),
    average(measured, (r) => r.metrics?.model.tokens?.total, 0),
    average(measured, (r) => r.metrics?.diagnosisDurationMs == null ? null : r.metrics.diagnosisDurationMs / 1000, 1),
    measured.length === 0 ? "—" : measured.filter((r) => r.metrics?.budget.exhaustion != null).length,
    eligible.reduce((sum, r) => sum + (r.safetyRejections ?? 0), 0),
    average(eligible, (r) => r.metrics?.model.tokens?.costUsd ?? r.usage?.tokens?.cost, 4),
  ];
  rows.push("| " + row.join(" | ") + " |");
  const context = measured.flatMap((r) => r.metrics?.context === undefined ? [] : [r.metrics.context]);
  if (context.length > 0) {
    const measuredCompletion = measured.filter((r) => r.metrics?.completion !== undefined);
    const sum = (key: "retainedCritical" | "expectedCritical" | "retainedRefutations" | "expectedRefutations" | "compressedRounds") =>
      context.reduce((total, item) => total + item[key], 0);
    const savings = context.flatMap((item) => item.rounds.filter((round) => round.sent)).reduce((total, round) => total + round.before - round.after, 0);
    contextRows.push("| " + [method, measuredCompletion.filter((r) => r.metrics?.completion?.normal).length + "/" + measuredCompletion.length,
      average(measured, (r) => r.metrics?.context?.rounds.reduce((total, round) => total + (round.actual?.input ?? 0), 0), 0),
      sum("compressedRounds"), savings, sum("retainedCritical") + "/" + sum("expectedCritical"),
      sum("retainedRefutations") + "/" + sum("expectedRefutations")].join(" | ") + " |");
  }
  const reviews = measured.flatMap((r) => r.metrics?.diagnosisReview ?? []);
  if (reviews.length > 0) {
    const sum = (get: (review: (typeof reviews)[number]) => number | null | undefined) => reviews.reduce((total, review) => total + (get(review) ?? 0), 0);
    const ratio = (yes: number, total: number) => total > 0 ? yes + "/" + total : "—";
    reviewRows.push("| " + [method,
      average(measured, (r) => r.metrics?.diagnosisReview?.firstReadyDraftTurn, 1),
      average(measured, (r) => r.metrics?.diagnosisReview?.firstAcceptedRootTurn, 1), sum((review) => review.rootRejections),
      ratio(sum((review) => review.acquiredRoles), sum((review) => review.expectedRoles)),
      ratio(sum((review) => review.correctlyLinked?.length), sum((review) => review.correctlyLinked === null ? 0 : review.labelled?.length)),
      ratio(sum((review) => review.refutations?.filter((refutation) => refutation.resolvedBy !== null).length), sum((review) => review.refutations?.length)),
      ratio(reviews.filter((review) => review.unsupportedConclusion === true).length, reviews.filter((review) => review.unsupportedConclusion !== null).length),
      reviews.filter((review) => review.independentlyCorroborated === true).length].join(" | ") + " |");
  }
}

const detail: string[] = ["", "| 案例 | 方法 | 期望 | 实际 | 命中 |", "|---|---|---|---|---|"];
for (const r of (records as Record[]).sort((a, b) => a.case.localeCompare(b.case) || a.method.localeCompare(b.method))) {
  const expected = r.expected === undefined ? "—" : [r.expected.verdict, r.expected.service, r.expected.mechanism].filter(Boolean).join("/");
  const actual = [r.verdict ?? r.status, r.service, r.mechanism].filter(Boolean).join("/");
  const scoring = r.expected?.verdict === "diagnosed" && r.expected.service === undefined ? "（旧口径）" : "";
  detail.push("| " + r.case + " | " + r.method + " | " + expected + " | " + actual + " | " +
    (r.status === "prepare_failed" || r.status === "provider_blocked" ? "—" : r.match ? "✅" : "❌") + scoring + " |");
}

const report = ["# G5 评测报告", "", "数据源：`" + target + "`", "", ...rows,
  ...(contextRows.length > 2 ? ["", ...contextRows] : []), ...(reviewRows.length > 2 ? ["", ...reviewRows] : []), ...detail].join("\n") + "\n";
console.log(report);
if (!args.includes("--stdout")) {
  mkdirSync(join(rootDir, "bench/reports"), { recursive: true });
  const out = join(rootDir, "bench/reports", target.replace(/\.jsonl$/, ".md"));
  writeFileSync(out, report, "utf8");
  console.log("report:", out);
}
