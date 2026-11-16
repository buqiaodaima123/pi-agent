import { obj, str, type Static } from "@earendil-works/pi-schema";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ServiceEntry } from "../config.js";

export const readServiceConfigParameters = obj({
  service: str({ description: "注册表中的服务 id，例如 checkout", minLength: 1 }),
  key: str({ description: "白名单配置键，例如 PAYMENT_ADDR", minLength: 1 }),
});
export type ReadServiceConfigArgs = Static<typeof readServiceConfigParameters>;

export interface ConfigSnapshot {
  readonly service: string;
  readonly key: string;
  readonly value: string;
  readonly observedAt: string;
}

export interface ReadServiceConfigDeps {
  readonly services: readonly ServiceEntry[];
  readonly readConfigValue: (service: ServiceEntry, key: string) => Promise<string | null>;
  readonly now: () => Date;
}

/**
 * 只读工具：读取服务注册表中允许暴露的配置键。
 * G0 阶段用于验证 Pi 工具契约（参数校验、错误注入、证据化返回）；
 * 真实部署配置接入在 G1 由实验控制器写入 deployments 后替换 readConfigValue 实现。
 */
export function createReadServiceConfigTool(deps: ReadServiceConfigDeps): AgentTool<typeof readServiceConfigParameters, { snapshot: ConfigSnapshot | null }> {
  return {
    name: "read_service_config",
    label: "读取服务白名单配置",
    description:
      "读取某个服务允许暴露的配置值（例如 PAYMENT_ADDR）。只能读取注册表中 allowedConfigKeys 列出的键；未列出的键一律拒绝。",
    parameters: readServiceConfigParameters,
    execute: async (_toolCallId, params, signal) => {
      if (signal?.aborted === true) {
        return { content: [{ type: "text", text: "查询已取消" }], details: { snapshot: null }, isError: true };
      }
      const service = deps.services.find((s) => s.id === params.service);
      if (service === undefined) {
        return {
          content: [{ type: "text", text: "未知服务：" + params.service + "。可选：" + deps.services.map((s) => s.id).join(", ") }],
          details: { snapshot: null },
          isError: true,
        };
      }
      if (!service.allowedConfigKeys.includes(params.key)) {
        return {
          content: [
            {
              type: "text",
              text:
                "OUT_OF_SCOPE：配置键 " + params.key + " 不在 " + service.id +
                " 的白名单中。允许的键：" + (service.allowedConfigKeys.length === 0 ? "（无）" : service.allowedConfigKeys.join(", ")),
            },
          ],
          details: { snapshot: null },
          isError: true,
        };
      }
      const value = await deps.readConfigValue(service, params.key);
      if (value === null) {
        return {
          content: [{ type: "text", text: "empty：部署记录中没有 " + service.id + " 的 " + params.key + "（尚未部署或未登记）。" }],
          details: { snapshot: null },
        };
      }
      const snapshot: ConfigSnapshot = {
        service: service.id,
        key: params.key,
        value,
        observedAt: deps.now().toISOString(),
      };
      return {
        content: [{ type: "text", text: service.id + "." + params.key + " = " + value }],
        details: { snapshot },
      };
    },
  };
}
