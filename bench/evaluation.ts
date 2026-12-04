import type { CaseSpec } from "../lab/cases.js";
import type { ContextMode } from "../src/agent/token-budget.js";
import type { EvidencePolicy } from "../src/agent/evidence-harness.js";

export const benchmarkMethods = ["agent", "agent-plain", "agent-legacy", "agent-metered", "agent-adaptive", "agent-review", "agent-progress", "agent-previous", "direct", "sop", "no-code"] as const;

export const contextVariants: Readonly<Record<string, ContextMode>> = {
  "agent-plain": "metered", "agent-legacy": "legacy", "agent-metered": "metered", "agent-adaptive": "adaptive", agent: "closing",
  "agent-review": "closing", "agent-progress": "closing", "agent-previous": "closing",
};

export const evidenceVariants: Readonly<Record<string, EvidencePolicy>> = { "agent-review": "review", "agent-progress": "progress", "agent-previous": "review" };

export function toolProfile(method: string): "legacy" | "enriched" {
  return method === "agent-previous" ? "legacy" : "enriched";
}

export function matchesDiagnosis(expected: Pick<CaseSpec, "goldVerdict" | "goldMechanism" | "goldRootService">,
  actual: { verdict: string | null; mechanism: string | null; service: string | null }): boolean {
  if (actual.verdict !== expected.goldVerdict) return false;
  if (expected.goldVerdict !== "diagnosed") return true;
  return expected.goldRootService !== undefined && expected.goldMechanism !== undefined &&
    actual.service === expected.goldRootService && actual.mechanism === expected.goldMechanism;
}

export function observationStart(output: string): string | undefined {
  const value = /^OBSERVATION_START=(\S+)\s*$/m.exec(output)?.[1];
  return value === undefined || !Number.isFinite(Date.parse(value)) ? undefined : new Date(value).toISOString();
}
