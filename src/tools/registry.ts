import type pg from "pg";
import type { AgentTool } from "@earendil-works/pi-agent-core";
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
  readonly scope: ToolScope;
  readonly allowedTables: readonly string[];
  readonly urls: { prometheus: string; opensearch: string; jaeger: string };
  readonly buildContext: () => Promise<DiagnosisContext>;
  readonly onSubmitted: (diagnosis: Diagnosis) => void;
}

/** 注册全部只读工具；顺序执行、按 run 作用域注入，模型无法覆盖 run 上下文（规格 §8.3）。 */
export function createToolRegistry(deps: ToolDeps): AgentTool<any>[] {
  const jaegerMapping = deps.mapping.sources.jaeger as JaegerMapping;
  return [
    createQueryMetricsTool({ pool: deps.pool, mapping: deps.mapping, baseUrl: deps.urls.prometheus, scope: deps.scope }),
    createSearchLogsTool({ pool: deps.pool, mapping: deps.mapping, baseUrl: deps.urls.opensearch, scope: deps.scope }),
    createFindTracesTool({ pool: deps.pool, mapping: jaegerMapping, baseUrl: deps.urls.jaeger, scope: deps.scope }),
    createGetTraceTool({ pool: deps.pool, mapping: jaegerMapping, baseUrl: deps.urls.jaeger, scope: deps.scope }),
    createGetDeploymentTool({ pool: deps.pool, scope: deps.scope }),
    createSearchCodeTool({ pool: deps.pool, repo: deps.repo, scope: deps.scope }),
    createReadCodeTool({ pool: deps.pool, repo: deps.repo, scope: deps.scope }),
    createDiffCodeTool({ pool: deps.pool, repo: deps.repo, scope: deps.scope }),
    createInspectDatabaseTool({ pool: deps.pool, businessPool: deps.businessPool, allowedTables: deps.allowedTables, scope: deps.scope }),
    createSubmitDiagnosisTool({ scope: deps.scope, buildContext: deps.buildContext, onSubmit: deps.onSubmitted }),
  ];
}
