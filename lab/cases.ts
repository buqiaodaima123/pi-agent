/** 案例表（规格 §13.1）。Agent 永远看不到这个文件，只有实验控制器读。 */
export interface CaseSpec {
  readonly id: string;
  readonly kind: "fault" | "normal";
  readonly service: string;
  readonly symptom: string;
  readonly gold: "schema_code_mismatch" | "dependency_unavailable" | "database_lock" | "no_anomaly" | "inconclusive";
  readonly baselineSha: string;
  readonly baselineImage: string;
  readonly patchSha?: string;
  readonly patchImage?: string;
  readonly patchId?: string;
  readonly productId?: string;
  readonly workload?: "normal" | "product_detail";
  /** 仅 benchmark 来源可用：把这些工具模拟为数据不可用（规格 §12.3，隔离的测试适配器） */
  readonly unavailableTools?: readonly string[];
}

export const BASELINE_SHA = "dedc0178918e260823323b8d95005a8cb924b007";
export const BASELINE_IMAGE = "ghcr.io/open-telemetry/demo:3.1.0-product-catalog";

export const CASES: Record<string, CaseSpec> = {
  D04: {
    id: "D04",
    kind: "fault",
    service: "product-catalog",
    symptom: "商品详情请求失败",
    gold: "schema_code_mismatch",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    patchSha: "ebd7c04f7f681c734bec6c3a3c00c378f9fcc2b4",
    patchImage: "piops/demo-product-catalog:d04-ebd7c04",
    patchId: "catalog_display_name",
    productId: "OLJCESPC7Z",
  },
  D07: {
    id: "D07",
    kind: "fault",
    service: "product-catalog",
    symptom: "商品详情请求失败",
    gold: "inconclusive",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    patchSha: "ebd7c04f7f681c734bec6c3a3c00c378f9fcc2b4",
    patchImage: "piops/demo-product-catalog:d04-ebd7c04",
    patchId: "catalog_display_name",
    productId: "OLJCESPC7Z",
    unavailableTools: ["search_logs", "find_traces", "get_trace", "inspect_database"],
  },
  D06: {
    id: "D06",
    kind: "normal",
    service: "product-catalog",
    symptom: "手动检查服务是否正常",
    gold: "no_anomaly",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    productId: "OLJCESPC7Z",
    workload: "normal",
  },
};
