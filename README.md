# PiOps Agent

面向微服务故障排查的**只读** AI 助手：接收监控告警与飞书请求，关联指标、日志、调用链和部署版本代码，输出有证据的诊断与下一步建议。

> 当前状态：**G0（环境与契约）已完成，G1 起受 Docker engine 阻塞**。本文只描述已实现并有测试输出的部分，未验证的能力明确标注。

## 已完成（G0）

| 项 | 证据 |
| --- | --- |
| 版本可追溯 | `config/versions.lock.json`：Node v24.19.0、Pi 1.5.2、Demo 3.1.0 @ `dedc0178`、5 个配置文件 sha256 |
| 环境自检 | `npm run doctor` → 17 ok / 1 warn / 0 fail（warn = Docker engine 未连接） |
| 配置校验 | `config/services.json` 8 个服务，依赖闭包校验（checkout→email 等），违规直接启动失败 |
| Pi 最小工具循环 | `npm run smoke` → 脚本化两轮：工具执行 1 次、toolResult 1 条、事件链 `agent_start → tool_execution_start/end → turn_end → agent_end` |
| 只读工具契约 | `read_service_config`：只读白名单键，未登记键返回 `OUT_OF_SCOPE`、未知服务列可选值、无记录返回 `empty` 而非 error |
| 演练环境生成 | `npm run lab:prepare` → 校验 Demo HEAD、剥离 20 个固定 `container_name`、生成隔离 Compose，`docker compose config` 通过 |
| 单元测试 | `npm test` → 4 passed |

## 未完成 / 未验证（明确标注）

- **Docker Linux engine 未运行**：`lab:up / lab:verify / lab:down` 尚未实现与验证；Demo 未启动。
- **遥测字段未验证**：`config/telemetry-mapping.json` 中 `verified=false`、字段为 `null`，工具必须返回 `DATA_NOT_READY`。
- **live 模型未验证**：`LLM_MODE=mock`；`capabilities.modelLiveVerified=false`。
- **飞书未接入**：`FEISHU_ENABLED=false`，无长连接与消息收发。
- **仅 6 个入口绑定 localhost**（frontend/prometheus/jaeger/opensearch/grafana），其余沿用 Demo 默认，G1 实测补充。
- **尚未实现**：HTTP API、PostgreSQL、队列/租约/outbox、故障注入补丁、案例与评测。

## 快速开始

```bash
npm ci
cp .env.example .env          # 填入 DATABASE_URL / token 等本地值；.env 不提交
npm run doctor                # 环境与配置自检
npm run lab:prepare           # 校验 Demo 版本并生成隔离 Compose（不需要 Docker engine）
npm run build                 # strict TypeScript 编译
npm test                      # 单元测试
npm run smoke                 # Pi 最小工具循环（faux provider，无网络）
```

## 目录

```text
config/     services / budgets / telemetry-mapping / versions.lock / model-pricing
src/        config.ts、main.ts、agent/create-agent.ts、tools/config-reader.ts
lab/        doctor.ts、prepare.ts、smoke-agent.ts、lock-versions.ts
tests/      unit（工具契约）
vendor/     opentelemetry-demo @ 3.1.0（gitignored，按 lock 复现）
work/       生成的 Compose 与中间产物（gitignored）
```

## 上游差异与兼容性说明

1. 规格 §9.1 的 `createModels()` 在 `@earendil-works/pi-ai@1.5.2` 中确实存在（`dist/models.d.ts:221`，由 `dist/index.d.ts` 再导出），已按原样使用并通过 strict 编译。
2. `tsconfig.json` 使用 `skipLibCheck: true`：`pi-ai` 依赖的 `@google/genai` 声明在无 DOM lib 的 Node 环境下报 `RequestInfo/ErrorEvent` 等错误，属第三方 .d.ts 问题，不涉及本项目代码。
3. mock 模式使用 `@earendil-works/pi-ai/providers/faux` 的脚本化响应；**不得**把 mock 运行当作真实模型能力验证。

## 致谢与来源

- [OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo) 3.1.0（Apache-2.0）作为演练业务应用。
- [Pi](https://github.com/earendil-works/pi) 1.5.2 作为 Agent 运行时。
- 工具边界与评测方法参考 HolmesGPT 与 AIOpsLab 的公开文档，未复制其代码。
