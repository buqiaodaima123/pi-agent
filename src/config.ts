import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type AppEnv = "local" | "test" | "lab";
export type LlmMode = "mock" | "live";

export interface LlmConfig {
  readonly mode: LlmMode;
  readonly provider: string;
  readonly modelId: string;
  readonly apiKeyPresent: boolean;
}

export interface FeishuConfig {
  readonly enabled: boolean;
  readonly appId: string | null;
  readonly appSecretPresent: boolean;
  readonly allowedChatIds: readonly string[];
  readonly alertChatId: string | null;
}

export interface SourceEndpoints {
  readonly prometheusUrl: string;
  readonly opensearchUrl: string;
  readonly jaegerUrl: string;
  readonly businessDbReadonlyUrl: string | null;
}

export interface AppConfig {
  readonly appEnv: AppEnv;
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  readonly apiBearerToken: string;
  readonly alertWebhookToken: string;
  readonly llm: LlmConfig;
  readonly feishu: FeishuConfig;
  readonly sources: SourceEndpoints;
  readonly workerConcurrency: number;
  readonly benchmarkMode: boolean;
}

export interface ServiceEntry {
  readonly id: string;
  readonly environment: string;
  readonly aliases: readonly string[];
  readonly dependencies: readonly string[];
  readonly repositoryId: string;
  readonly sourceRoot: string;
  readonly allowedCodePaths: readonly string[];
  readonly telemetryServiceName: string;
  readonly logIndexPattern: string;
  readonly metricTemplateIds: readonly string[];
  readonly allowedDatabaseViews: readonly string[];
  readonly allowedConfigKeys: readonly string[];
  readonly notificationChatId: string | null;
  readonly telemetryVerified: boolean;
  readonly allowedDatabaseTables?: readonly string[];
}

export interface ServicesConfig {
  readonly version: number;
  readonly environment: string;
  readonly registryStatus: string;
  readonly services: readonly ServiceEntry[];
}

/** provider → 凭证环境变量（新增 provider 时在此登记）。 */
export function providerApiKeyEnv(provider: string): string | null {
  switch (provider) {
    case "anthropic":
      return "ANTHROPIC_API_KEY";
    case "deepseek":
      return "DEEPSEEK_API_KEY";
    case "openai":
      return "OPENAI_API_KEY";
    default:
      return null;
  }
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function requireEnv(name: string): string {
  const value = env(name);
  if (value === undefined) throw new ConfigError("missing required env: " + name);
  return value;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new ConfigError("invalid port: " + raw);
  }
  return n;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], name: string): T {
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new ConfigError("invalid " + name + ": " + value + " (allowed: " + allowed.join(", ") + ")");
}

export function loadAppConfig(): AppConfig {
  const appEnv = oneOf(env("APP_ENV") ?? "local", ["local", "test", "lab"] as const, "APP_ENV");
  const llmMode = oneOf(env("LLM_MODE") ?? "mock", ["mock", "live"] as const, "LLM_MODE");
  const provider = env("LLM_PROVIDER") ?? "anthropic";
  const modelId = env("LLM_MODEL") ?? "";
  const apiKeyEnv = providerApiKeyEnv(provider);
  const apiKeyPresent = apiKeyEnv === null ? false : env(apiKeyEnv) !== undefined;

  if (llmMode === "live") {
    if (modelId === "") throw new ConfigError("LLM_MODE=live requires LLM_MODEL");
    if (apiKeyEnv === null) throw new ConfigError("unsupported LLM_PROVIDER: " + provider);
    if (!apiKeyPresent) throw new ConfigError("LLM_MODE=live requires " + apiKeyEnv + " for provider " + provider);
  }

  const feishuEnabled = (env("FEISHU_ENABLED") ?? "false") === "true";
  const allowed = (env("FEISHU_ALLOWED_CHAT_IDS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const alertChatId = env("FEISHU_ALERT_CHAT_ID") ?? null;
  if (feishuEnabled) {
    if (env("FEISHU_APP_ID") === undefined) throw new ConfigError("FEISHU_ENABLED=true requires FEISHU_APP_ID");
    if (env("FEISHU_APP_SECRET") === undefined) throw new ConfigError("FEISHU_ENABLED=true requires FEISHU_APP_SECRET");
    if (alertChatId !== null && !allowed.includes(alertChatId)) {
      throw new ConfigError("FEISHU_ALERT_CHAT_ID must be inside FEISHU_ALLOWED_CHAT_IDS");
    }
  }

  return {
    appEnv,
    host: env("APP_HOST") ?? "0.0.0.0",
    port: parsePort(env("APP_PORT"), 3000),
    databaseUrl: requireEnv("DATABASE_URL"),
    apiBearerToken: requireEnv("API_BEARER_TOKEN"),
    alertWebhookToken: requireEnv("ALERT_WEBHOOK_TOKEN"),
    llm: { mode: llmMode, provider, modelId, apiKeyPresent },
    feishu: {
      enabled: feishuEnabled,
      appId: env("FEISHU_APP_ID") ?? null,
      appSecretPresent: env("FEISHU_APP_SECRET") !== undefined,
      allowedChatIds: allowed,
      alertChatId,
    },
    sources: {
      prometheusUrl: env("PROMETHEUS_URL") ?? "http://127.0.0.1:9090",
      opensearchUrl: env("OPENSEARCH_URL") ?? "http://127.0.0.1:9200",
      jaegerUrl: env("JAEGER_URL") ?? "http://127.0.0.1:16686",
      businessDbReadonlyUrl: env("BUSINESS_DB_READONLY_URL") ?? null,
    },
    workerConcurrency: Number(env("WORKER_CONCURRENCY") ?? "2"),
    benchmarkMode: (env("BENCHMARK_MODE") ?? "false") === "true",
  };
}

function readJson<T>(rootDir: string, relativePath: string): T {
  const fullPath = join(rootDir, relativePath);
  if (!existsSync(fullPath)) throw new ConfigError("missing config file: " + relativePath);
  try {
    return JSON.parse(readFileSync(fullPath, "utf8")) as T;
  } catch (error) {
    throw new ConfigError("invalid JSON in " + relativePath + ": " + (error as Error).message);
  }
}

export function loadServices(rootDir: string): ServicesConfig {
  const cfg = readJson<ServicesConfig>(rootDir, "config/services.json");
  const ids = new Set<string>();
  for (const service of cfg.services) {
    if (ids.has(service.id)) throw new ConfigError("duplicate service id: " + service.id);
    ids.add(service.id);
  }
  for (const service of cfg.services) {
    for (const dep of service.dependencies) {
      if (!ids.has(dep)) {
        throw new ConfigError("service " + service.id + " depends on unregistered service: " + dep);
      }
    }
  }
  return cfg;
}

export interface BudgetsConfig {
  readonly version: number;
  readonly run: {
    readonly deadlineSeconds: number;
    readonly maxModelRequests: number;
    readonly maxToolCalls: number;
    readonly reservedModelRequestsForResult: number;
    readonly maxEvidenceBytesPerRun: number;
  };
  readonly model: {
    readonly requestTimeoutSeconds: number;
    readonly maxOutputTokens: number;
    readonly maxInputTokensPerRun: number;
    readonly maxOutputTokensPerRun: number;
    readonly maxVisibleContextTokens: number;
  };
  readonly tools: {
    readonly defaultTimeoutSeconds: number;
    readonly codeTimeoutSeconds: number;
    readonly databaseTimeoutSeconds: number;
    readonly maxVisibleResultChars: number;
    readonly retryableAttempts: number;
  };
  readonly queue: {
    readonly workerConcurrency: number;
    readonly leaseSeconds: number;
    readonly heartbeatSeconds: number;
    readonly reaperIntervalSeconds: number;
    readonly maxAttempts: number;
    readonly backlogLimit: number;
  };
  readonly notifications: {
    readonly maxAttempts: number;
    readonly backoffSeconds: readonly number[];
    readonly jitterRatio: number;
  };
}

export function loadBudgets(rootDir: string): BudgetsConfig {
  return readJson<BudgetsConfig>(rootDir, "config/budgets.json");
}

export interface TelemetryMapping {
  readonly version: number;
  readonly status: string;
  readonly verified: boolean;
  readonly verifiedAt: string | null;
  readonly sources: {
    readonly prometheus: { readonly baseUrlEnv: string; readonly scrapeIntervalSeconds: number | null };
    readonly opensearch: {
      readonly baseUrlEnv: string;
      readonly indexPattern: string;
      readonly fields: {
        readonly timestamp: string | null;
        readonly serviceName: string | null;
        readonly severity: string | null;
        readonly body: string | null;
        readonly traceId: string | null;
        readonly spanId?: string | null;
      };
    };
    readonly jaeger: { readonly baseUrlEnv: string };
  };
  readonly metricTemplates: Record<string, { readonly query: string | null; readonly unit: string; readonly notes: string }>;
}

export function loadTelemetryMapping(rootDir: string): TelemetryMapping {
  return readJson<TelemetryMapping>(rootDir, "config/telemetry-mapping.json");
}

export interface Capabilities {
  readonly modelConfigured: boolean;
  readonly modelLiveVerified: false;
  readonly feishuConfigured: boolean;
  readonly telemetryVerified: boolean;
  readonly servicesConfigured: number;
}

export function describeCapabilities(
  config: AppConfig,
  services: ServicesConfig,
  telemetry: TelemetryMapping,
): Capabilities {
  return {
    modelConfigured: config.llm.mode === "live" && config.llm.modelId !== "" && config.llm.apiKeyPresent,
    modelLiveVerified: false,
    feishuConfigured: config.feishu.enabled && config.feishu.appId !== null && config.feishu.appSecretPresent,
    telemetryVerified: telemetry.verified,
    servicesConfigured: services.services.length,
  };
}
