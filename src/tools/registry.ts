import type pg from "pg";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { obj, str, int, opt, oneOf } from "@earendil-works/pi-schema";
import type { CodeRepository } from "../adapters/code.js";
import type { JaegerMapping } from "../adapters/jaeger.js";
import type { TelemetryMapping } from "../config.js";
import type { Diagnosis, DiagnosisContext } from "../domain/diagnosis.js";
import { createDiffCodeTool, createReadCodeTool, createSearchCodeTool } from "./code.js";
import { createQueryMetricsTool, type ToolScope } from "./metrics.js";
import { createSearchLogsTool } from "./logs.js";
import { createGetTraceTool, createFindTracesTool } from "./traces.js";
import { createGetDeploymentTool } from "./deployment.js";
import { createInspectDatabaseTool } from "./database.js";
import { createSubmitDiagnosisTool } from "./submit-diagnosis.js";

export interface ToolDeps {
  readonly pool: pg.Pool;
  readonly businessPool: pg.Pool | null;
  readonly mapping: TelemetryMapping;
  readonly repo: CodeRepository;
  readonly allowedCodePaths?: Readonly<Record<string, readonly string[]>>;
  readonly scope: ToolScope;
  readonly allowedTables: readonly string[];
  readonly allowedTablesByService?: Readonly<Record<string, readonly string[]>>;
  readonly evidenceToolProfile?: "legacy" | "enriched";
  readonly urls: { prometheus: string; opensearch: string; jaeger: string };
  readonly buildContext: () => Promise<DiagnosisContext>;
  readonly onSubmitted: (diagnosis: Diagnosis) => void;
  readonly onReview?: Parameters<typeof createSubmitDiagnosisTool>[0]["onReview"];
}

/** 注册全部只读工具；顺序执行、按 run 作用域注入，模型无法覆盖 run 上下文（规格 §8.3）。 */
export function createToolRegistry(deps: ToolDeps): AgentTool<any>[] {
  const jaegerMapping = deps.mapping.sources.jaeger as JaegerMapping;
  const codeDeps = { pool: deps.pool, repo: deps.repo, scope: deps.scope, allowedPaths: deps.allowedCodePaths };
  const databaseTraces = new Map<string, string>();
  const traceDeps = { pool: deps.pool, mapping: jaegerMapping, baseUrl: deps.urls.jaeger, scope: deps.scope, allowedTables: deps.allowedTables,
    allowedTablesByService: deps.allowedTablesByService, databaseTraces,
    discovered: new Set(deps.scope.suppliedTraceIds ?? []) };
  const metrics = createQueryMetricsTool({ pool: deps.pool, mapping: deps.mapping, baseUrl: deps.urls.prometheus, scope: deps.scope });
  const find = createFindTracesTool(traceDeps);
  const trace = createGetTraceTool(traceDeps);
  const database = createInspectDatabaseTool({ pool: deps.pool, businessPool: deps.businessPool, allowedTables: deps.allowedTables,
    allowedTablesByService: deps.allowedTablesByService, scope: deps.scope, onHistoricalTrace: (id, service) => {
      traceDeps.discovered.add(id);
      databaseTraces.set(id, service);
    } });
  const legacy = deps.evidenceToolProfile === "legacy";
  const service = str({ minLength: 1, maxLength: 100 });
  const start = str({ minLength: 20, maxLength: 40 });
  const end = str({ minLength: 20, maxLength: 40 });
  return [
    legacy ? { ...metrics, description: "按服务查询固定模板指标（错误率、请求率、P95 延迟）。",
      parameters: obj({ service, start, end, metric: oneOf(["http_error_rate", "http_request_rate", "http_latency_p95"]) }),
      execute: (id, args) => metrics.execute(id, { service: args.service, start: args.start, end: args.end, metric: args.metric }) } : metrics,
    createSearchLogsTool({ pool: deps.pool, mapping: deps.mapping, baseUrl: deps.urls.opensearch, scope: deps.scope }),
    legacy ? { ...find, description: "按服务与时间窗查找调用链摘要（最多 10 条）。",
      parameters: obj({ service, start, end, minDurationMs: opt(int({ minimum: 0, maximum: 600_000 })), limit: opt(int({ minimum: 1, maximum: 10 })) }),
      execute: (id, args) => find.execute(id, { service: args.service, start: args.start, end: args.end, minDurationMs: args.minDurationMs, limit: args.limit }) } : find,
    legacy ? { ...trace, description: "读取告警提供或本次查询查到的 traceId。",
      parameters: obj({ traceId: str({ minLength: 8, maxLength: 64 }) }), execute: (id, args) => trace.execute(id, { traceId: args.traceId }) } : trace,
    createGetDeploymentTool({ pool: deps.pool, scope: deps.scope }),
    createSearchCodeTool(codeDeps),
    createReadCodeTool(codeDeps),
    createDiffCodeTool(codeDeps),
    legacy ? { ...database, description: "只读检查业务库表结构、当前锁等待或连接分布。不接受 SQL。",
      parameters: obj({ service, view: oneOf(["schema", "locks", "connections"]), table: opt(str({ maxLength: 100 })) }),
      execute: (id, args) => database.execute(id, { service: args.service, view: args.view, table: args.table }) } : database,
    createSubmitDiagnosisTool({ scope: deps.scope, buildContext: deps.buildContext, onSubmit: deps.onSubmitted, onReview: deps.onReview }),
  ];
}
