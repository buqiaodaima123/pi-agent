import { obj, str, opt, int, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type pg from "pg";
import { diffCode, readCode, searchCode, type CodeRepository } from "../adapters/code.js";
import { saveEvidence } from "../evidence/store.js";
import { assertInScope, replyEmpty, replyError, replyOk, toAgentResult } from "./contracts.js";
import type { ToolScope } from "./metrics.js";

interface CodeToolDeps {
  pool: pg.Pool;
  repo: CodeRepository;
  scope: ToolScope;
  allowedPaths?: Readonly<Record<string, readonly string[]>>;
}

function serviceRepository(deps: CodeToolDeps, service: string): CodeRepository {
  return deps.allowedPaths === undefined ? deps.repo : { ...deps.repo, allowedPaths: deps.allowedPaths[service] ?? [] };
}

async function registeredShas(pool: pg.Pool, service: string, limit = 10): Promise<string[]> {
  const result = await pool.query<{ source_sha: string }>(
    "SELECT source_sha FROM deployments WHERE service = $1 AND environment = 'lab' ORDER BY effective_from DESC LIMIT $2",
    [service, limit],
  );
  return result.rows.map((row) => row.source_sha);
}

export const searchCodeParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  revision: str({ minLength: 40, maxLength: 40 }),
  query: str({ minLength: 1, maxLength: 200 }),
  pathPrefix: opt(str({ maxLength: 200 })),
});
export type SearchCodeArgs = Static<typeof searchCodeParameters>;

export const readCodeParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  revision: str({ minLength: 40, maxLength: 40 }),
  path: str({ minLength: 1, maxLength: 300 }),
  startLine: opt(int({ minimum: 1, maximum: 100_000 })),
  endLine: opt(int({ minimum: 1, maximum: 100_000 })),
});
export type ReadCodeArgs = Static<typeof readCodeParameters>;

export const diffCodeParameters = obj({
  service: str({ minLength: 1, maxLength: 100 }),
  fromRevision: str({ minLength: 40, maxLength: 40 }),
  toRevision: str({ minLength: 40, maxLength: 40 }),
  path: opt(str({ maxLength: 300 })),
});
export type DiffCodeArgs = Static<typeof diffCodeParameters>;

export function createSearchCodeTool(deps: CodeToolDeps): AgentTool<typeof searchCodeParameters, unknown> {
  return {
    name: "search_code",
    label: "检索源码",
    description: "在已登记 revision 的源码中做字面检索（最多 30 条），只允许注册仓库与允许路径。",
    parameters: searchCodeParameters,
    execute: async (toolCallId, params: SearchCodeArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        const shas = await registeredShas(deps.pool, params.service);
        if (!shas.includes(params.revision)) return toAgentResult(replyError("SOURCE_REVISION_UNKNOWN", "revision 未登记为 " + params.service + " 的部署版本；已知：" + shas.map((s) => s.slice(0, 8)).join(",")));
        const hits = searchCode(serviceRepository(deps, params.service), params.revision, params.query, params.pathPrefix);
        if (hits.length === 0) return toAgentResult(replyEmpty({ revision: params.revision, query: params.query }));
        const evidence = await saveEvidence(deps.pool, {
          maxRunBytes: deps.scope.maxEvidenceBytes,
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "search_code",
          kind: "code", service: params.service, environment: deps.scope.environment,
          observedAt: new Date().toISOString(), temporalScope: "incident_window",
          source: { backend: "git", queryHash: "search:" + params.query, revision: params.revision },
          summary: "在 " + params.revision.slice(0, 8) + " 检索到 " + hits.length + " 处：" + hits.slice(0, 3).map((h) => h.path + ":" + h.line).join(", "),
          facts: { hits },
          truncated: hits.length >= 30,
        });
        return toAgentResult(replyOk({ revision: params.revision, hits }, [evidence.id], hits.length >= 30));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith("OUT_OF_SCOPE") || message.startsWith("INVALID_ARGUMENT")) return toAgentResult(replyError("OUT_OF_SCOPE", message));
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", message, true));
      }
    },
  };
}

export function createReadCodeTool(deps: CodeToolDeps): AgentTool<typeof readCodeParameters, unknown> {
  return {
    name: "read_code",
    label: "读取源码",
    description: "按行读取已登记 revision 的源码片段（最多 160 行），返回真实行号。",
    parameters: readCodeParameters,
    execute: async (toolCallId, params: ReadCodeArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        const shas = await registeredShas(deps.pool, params.service);
        if (!shas.includes(params.revision)) return toAgentResult(replyError("SOURCE_REVISION_UNKNOWN", "revision 未登记"));
        const result = readCode(serviceRepository(deps, params.service), params.revision, params.path, params.startLine ?? 1, params.endLine ?? (params.startLine ?? 1) + 159);
        const evidence = await saveEvidence(deps.pool, {
          maxRunBytes: deps.scope.maxEvidenceBytes,
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "read_code",
          kind: "code", service: params.service, environment: deps.scope.environment,
          observedAt: new Date().toISOString(), temporalScope: "incident_window",
          source: { backend: "git", queryHash: "read:" + params.path, revision: params.revision },
          summary: params.revision.slice(0, 8) + ":" + params.path + " 第 " + (params.startLine ?? 1) + " 行起",
          facts: { sha: result.sha, path: result.path, text: result.text },
          truncated: result.text.length > 8000,
        });
        return toAgentResult(replyOk({ sha: result.sha, path: result.path, totalLines: result.totalLines, text: result.text }, [evidence.id]));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith("OUT_OF_SCOPE") || message.startsWith("INVALID_ARGUMENT")) return toAgentResult(replyError("OUT_OF_SCOPE", message));
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", message, true));
      }
    },
  };
}

export function createDiffCodeTool(deps: CodeToolDeps): AgentTool<typeof diffCodeParameters, unknown> {
  return {
    name: "diff_code",
    label: "比较版本差异",
    description: "比较两个已登记版本之间的代码差异（最多 200 行）。",
    parameters: diffCodeParameters,
    execute: async (toolCallId, params: DiffCodeArgs) => {
      try {
        assertInScope(params.service, deps.scope.allowedServices);
        const shas = await registeredShas(deps.pool, params.service);
        if (!shas.includes(params.fromRevision) || !shas.includes(params.toRevision)) {
          return toAgentResult(replyError("SOURCE_REVISION_UNKNOWN", "diff 的两个 revision 都必须已登记"));
        }
        const diff = diffCode(serviceRepository(deps, params.service), params.fromRevision, params.toRevision, params.path);
        const evidence = await saveEvidence(deps.pool, {
          maxRunBytes: deps.scope.maxEvidenceBytes,
          runId: deps.scope.runId, attemptId: deps.scope.attemptId, toolCallId, tool: "diff_code",
          kind: "code", service: params.service, environment: deps.scope.environment,
          observedAt: new Date().toISOString(), temporalScope: "incident_window",
          source: { backend: "git", queryHash: params.fromRevision.slice(0, 8) + ".." + params.toRevision.slice(0, 8), revision: params.toRevision },
          summary: "diff " + params.fromRevision.slice(0, 8) + ".." + params.toRevision.slice(0, 8),
          facts: { diff: diff.text },
          truncated: diff.truncated,
        });
        return toAgentResult(replyOk({ diff: diff.text }, [evidence.id], diff.truncated));
      } catch (error) {
        const message = (error as Error).message;
        if (message.startsWith("OUT_OF_SCOPE")) return toAgentResult(replyError("OUT_OF_SCOPE", message));
        return toAgentResult(replyError("BACKEND_UNAVAILABLE", message, true));
      }
    },
  };
}
