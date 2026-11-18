/** 案例表（规格 §13.1）。Agent 永远看不到这个文件，只有实验控制器读。 */
export interface CaseSpec {
  readonly id: string;
  readonly kind: "fault" | "normal" | "flag" | "migration" | "stop" | "config" | "recovered";
  readonly service: string;
  readonly symptom: string;
  readonly goldVerdict: "diagnosed" | "inconclusive" | "no_anomaly";
  readonly goldMechanism?: "schema_code_mismatch" | "dependency_unavailable" | "dependency_latency" | "database_lock" | "other";
  readonly baselineSha: string;
  readonly baselineImage: string;
  readonly patchSha?: string;
  readonly patchImage?: string;
  readonly patchId?: string;
  readonly productId?: string;
  readonly workload?: "normal" | "product_detail";
  readonly unavailableTools?: readonly string[];
  /** 开关类案例：要打开的开关 */
  readonly flags?: Readonly<Record<string, string>>;
  /** 打开开关后需要重启的服务（清掉长连接，保证开关 100% 生效） */
  readonly restartServices?: readonly string[];
  /** prepare 后生成一段针对性流量，保证分析窗口内有足够样本 */
  readonly traffic?: { readonly profile: "checkout" | "intl_checkout" | "product_detail" | "normal"; readonly seconds: number };
  /** oracle 类型，决定 prepare 后如何断言"故障真的生效" */
  readonly oracle?: "catalog_schema" | "detail_ok" | "checkout_declined" | "checkout_slow_fail" | "checkout_500" | "intl_slow" | "catalog_slow" | "migration_ok";
}

export const BASELINE_SHA = "dedc0178918e260823323b8d95005a8cb924b007";
export const BASELINE_IMAGE = "ghcr.io/open-telemetry/demo:3.1.0-product-catalog";
const PATCH_SHA = "ebd7c04f7f681c734bec6c3a3c00c378f9fcc2b4";
const PATCH_IMAGE = "piops/demo-product-catalog:d04-ebd7c04";

export const CASES: Record<string, CaseSpec> = {
  D01: {
    id: "D01",
    kind: "flag",
    service: "checkout",
    symptom: "结算失败（支付被拒）",
    goldVerdict: "diagnosed",
    goldMechanism: "other",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    flags: { paymentFailure: "100%" },
    oracle: "checkout_declined",
    productId: "OLJCESPC7Z",
    traffic: { profile: "checkout", seconds: 45 },
  },
  D02: {
    id: "D02",
    kind: "flag",
    service: "checkout",
    symptom: "结算失败（支付服务不可达）",
    goldVerdict: "diagnosed",
    goldMechanism: "dependency_unavailable",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    flags: { paymentUnreachable: "on" },
    restartServices: ["checkout"],
    oracle: "checkout_slow_fail",
    productId: "OLJCESPC7Z",
    traffic: { profile: "checkout", seconds: 60 },
  },
  D03: {
    id: "D03",
    kind: "flag",
    service: "shipping",
    symptom: "国际地址结算变慢",
    goldVerdict: "diagnosed",
    goldMechanism: "dependency_latency",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    flags: { intlShippingSlowdown: "5sec" },
    oracle: "intl_slow",
    productId: "OLJCESPC7Z",
    traffic: { profile: "intl_checkout", seconds: 60 },
  },
  D04: {
    id: "D04",
    kind: "fault",
    service: "product-catalog",
    symptom: "商品详情请求失败",
    goldVerdict: "diagnosed",
    goldMechanism: "schema_code_mismatch",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    patchSha: PATCH_SHA,
    patchImage: PATCH_IMAGE,
    patchId: "catalog_display_name",
    productId: "OLJCESPC7Z",
    oracle: "catalog_schema",
  },
  D05: {
    id: "D05",
    kind: "flag",
    service: "product-catalog",
    symptom: "商品接口变慢",
    goldVerdict: "diagnosed",
    goldMechanism: "database_lock",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    flags: { productCatalogLockContention: "on" },
    oracle: "catalog_slow",
    productId: "OLJCESPC7Z",
    traffic: { profile: "product_detail", seconds: 30 },
  },
  D06: {
    id: "D06",
    kind: "normal",
    service: "product-catalog",
    symptom: "手动检查服务是否正常",
    goldVerdict: "no_anomaly",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    productId: "OLJCESPC7Z",
    workload: "normal",
    oracle: "detail_ok",
  },
  D07: {
    id: "D07",
    kind: "fault",
    service: "product-catalog",
    symptom: "商品详情请求失败（数据源不可读）",
    goldVerdict: "inconclusive",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    patchSha: PATCH_SHA,
    patchImage: PATCH_IMAGE,
    patchId: "catalog_display_name",
    productId: "OLJCESPC7Z",
    unavailableTools: ["search_logs", "find_traces", "get_trace", "inspect_database"],
    oracle: "catalog_schema",
  },
  D08: {
    id: "D08",
    kind: "migration",
    service: "product-catalog",
    symptom: "发布后检查商品详情是否正常",
    goldVerdict: "no_anomaly",
    baselineSha: PATCH_SHA,
    baselineImage: PATCH_IMAGE,
    patchSha: PATCH_SHA,
    patchImage: PATCH_IMAGE,
    patchId: "catalog_display_name",
    productId: "OLJCESPC7Z",
    oracle: "migration_ok",
  },
  T01: {
    id: "T01",
    kind: "stop",
    service: "checkout",
    symptom: "结算失败（支付服务不可达）",
    goldVerdict: "diagnosed",
    goldMechanism: "dependency_unavailable",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    oracle: "checkout_500",
    productId: "OLJCESPC7Z",
    traffic: { profile: "checkout", seconds: 45 },
  },
  T02: {
    id: "T02",
    kind: "stop",
    service: "quote",
    symptom: "运费计算失败（quote 不可达）",
    goldVerdict: "diagnosed",
    goldMechanism: "dependency_unavailable",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    oracle: "checkout_500",
    productId: "OLJCESPC7Z",
    traffic: { profile: "checkout", seconds: 45 },
  },
  T03: {
    id: "T03",
    kind: "flag",
    service: "shipping",
    symptom: "部分结算变慢（国际地址 10 秒）",
    goldVerdict: "diagnosed",
    goldMechanism: "dependency_latency",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    flags: { intlShippingSlowdown: "10sec" },
    oracle: "intl_slow",
    productId: "OLJCESPC7Z",
    traffic: { profile: "intl_checkout", seconds: 45 },
  },
  T06: {
    id: "T06",
    kind: "config",
    service: "checkout",
    symptom: "结算失败（payment 地址配置错误）",
    goldVerdict: "diagnosed",
    goldMechanism: "dependency_unavailable",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    oracle: "checkout_500",
    productId: "OLJCESPC7Z",
    traffic: { profile: "checkout", seconds: 45 },
  },
  T08: {
    id: "T08",
    kind: "recovered",
    service: "product-catalog",
    symptom: "手动检查当前服务（故障已恢复）",
    goldVerdict: "no_anomaly",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    patchSha: PATCH_SHA,
    patchImage: PATCH_IMAGE,
    patchId: "catalog_display_name",
    productId: "OLJCESPC7Z",
    oracle: "detail_ok",
  },
  T09: {
    id: "T09",
    kind: "fault",
    service: "product-catalog",
    symptom: "商品详情请求失败（日志/链路/DB 不可读）",
    goldVerdict: "inconclusive",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    patchSha: PATCH_SHA,
    patchImage: PATCH_IMAGE,
    patchId: "catalog_display_name",
    productId: "OLJCESPC7Z",
    unavailableTools: ["search_logs", "find_traces", "get_trace", "inspect_database"],
    oracle: "catalog_schema",
  },
  T12: {
    id: "T12",
    kind: "normal",
    service: "product-catalog",
    symptom: "手动检查服务是否正常（窗口内无异常）",
    goldVerdict: "no_anomaly",
    baselineSha: BASELINE_SHA,
    baselineImage: BASELINE_IMAGE,
    productId: "OLJCESPC7Z",
    workload: "normal",
    oracle: "detail_ok",
  },
};
