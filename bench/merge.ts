import { readFileSync, writeFileSync } from "node:fs";
const base = readFileSync("bench/results/run-2026-11-18T04-18-17-866Z.jsonl", "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const t07 = readFileSync("bench/results/run-2026-11-18T04-56-08-536Z.jsonl", "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const t03 = readFileSync("bench/results/run-2026-11-18T05-01-53-013Z.jsonl", "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const kept = base.filter((r) => r.case !== "T07" && !(r.case === "T03" && r.method === "no-code" && r.repeat === 1));
const combined = [...kept, ...t07, ...t03];
writeFileSync("bench/results/combined-g5.jsonl", combined.map((r) => JSON.stringify(r)).join("\n") + "\n");
console.log("combined:", combined.length);
for (const r of combined.filter((r) => r.case === "T07")) console.log(r.method, r.repeat, r.verdict, r.mechanism, r.match);
