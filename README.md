# PiOps Agent

面向微服务故障排查的**只读** AI 助手：接收监控告警与飞书请求，关联指标、日志、调用链和部署版本代码，输出有证据的诊断与下一步建议。

> 当前状态：**G0 完成；G2 的领域契约、迁移、队列与 outbox 已实现（单元测试通过，数据库集成测试因无 PostgreSQL 显式跳过）；G1 与真实链路仍受 Docker engine 阻塞。**
> 本文只描述已实现并有测试输出的部分，未验证能力一律标注。

## 已完成

| 项 | 证据 |
| --- | --- |
| 版本可追溯 | `config/versions.lock.json`：Node v24.19.0、Pi 1.5.2、Demo 3.1.0 @ `dedc0178`、配置 sha256 |
| 环境自检 | `npm run doctor`：17 ok / 1 warn / 0 fail（warn = Docker engine 未连接） |
| 配置校验 | 8 个服务注册表 + 依赖闭包校验；预算/遥测/价格配置加载；配置漂移检测 |
| Pi 最小工具循环 | `npm run smoke`：工具执行 1 次、toolResult 1 条，事件链 `agent_start → tool_execution_start/end → turn_end → agent_end` |
| 只读工具契约 | `read_service_config`：白名单键、`OUT_OF_SCOPE`、未知服务可选值、`empty` 不设 isError |
| 演练环境生成 | `npm run lab:prepare`：校验 Demo HEAD、剥离 20 个固定 `container_name`、`docker compose config` 通过 |
| 领域契约 | `IncidentInput`（告警窗口 ≤30min、ISO 时间、traceIds ≤5）、`Diagnosis`（verdict 三态、两类互补证据、no_anomaly 需正向证据、引用/窗口/服务校验）、`Evidence`、`ToolReply`（error 与 empty 分离） |
| 去重键 | episode key / receipt key / incident key（§10.2），新 `startsAt` 视为新事件，resolved 不新开 run |
| 迁移 | `migrations/001_init.sql`：11 张表、部分唯一索引（每事件至多一个 active run）、fencing 字段 |
| 队列与恢复 | `claimNextRun`（`FOR UPDATE SKIP LOCKED` + lease + attempt + deadline）、`heartbeat` token 校验、`reapStaleRuns` 幂等回收 |
| 完成与通知 | `finishRun` 同事务写 diagnosis + completed + final outbox，旧 lease 抛 `LeaseLostError`；outbox 退避 1/5/15/60/180s + jitter |
| 测试 | `npm test` → **22 passed**；`npm run test:integration` → 5 skipped（无 PostgreSQL，显式跳过） |

## 未完成 / 未验证（明确标注）

- **Docker engine 未运行**：Demo 未启动，`lab:up/verify/down` 未实现；三种遥测探针未执行。
- **无 PostgreSQL 实例**：`db:migrate` 与集成测试未在真实库跑过；当前仅静态检查 + 跳过。
- **遥测字段未验证**：`config/telemetry-mapping.json` `verified=false`、字段为 null，工具必须返回 `DATA_NOT_READY`。
- **live 模型未验证**：`LLM_MODE=mock`，`modelLiveVerified=false`。
- **飞书未接入**：无长连接、无收发验证。
- **未实现**：HTTP API、Worker 主循环、命令解析、故障注入补丁、案例与评测、压测。

## 快速开始

```bash
npm ci
cp .env.example .env      # 本地值；.env 不提交
npm run doctor            # 环境与配置自检
npm run lab:prepare       # 校验 Demo 版本并生成隔离 Compose（不需要 Docker engine）
npm run build             # strict TypeScript 编译
npm test                  # 单元测试（22）
npm run smoke             # Pi 最小工具循环（faux provider，无网络）
# 有 PostgreSQL 时：
# DATABASE_URL=... npm run db:migrate
# PIOPS_TEST_DATABASE_URL=... npm run test:integration
```

## 目录

```text
config/        services / budgets / telemetry-mapping / versions.lock / model-pricing
migrations/    001_init.sql（本应用库，不是业务故障补丁）
src/domain/    incident / diagnosis / evidence（schema + 校验）
src/storage/   db 连接池、ingest 事务去重、finish 事务
src/queue/     领取、lease、heartbeat、回收
src/notifications/ outbox 领取、退避、标记
src/tools/     read_service_config（G0 契约示例）
src/agent/     create-agent（Pi 1.5.2 接法）
lab/           doctor、prepare、smoke、lock-versions
tests/         unit（22）、integration（需 PG）
```

## 上游差异与兼容性说明

1. `createModels()` 在 `@earendil-works/pi-ai@1.5.2` 中存在（`dist/models.d.ts:221`，由 `dist/index.d.ts` 再导出），按规格原样使用并通过 strict 编译。
2. `tsconfig.json` 开启 `skipLibCheck: true`：`pi-ai` 依赖的 `@google/genai` 声明在无 DOM lib 的 Node 环境报 `RequestInfo/ErrorEvent` 等错误，属第三方 .d.ts 问题。
3. mock 模式用 `@earendil-works/pi-ai/providers/faux`，**不得**作为真实模型能力验证。
4. 集成测试在没有 `PIOPS_TEST_DATABASE_URL` 时输出 skipped，不使用内存 Map 冒充数据库。

## 致谢与来源

- [OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo) 3.1.0（Apache-2.0）作为演练业务应用。
- [Pi](https://github.com/earendil-works/pi) 1.5.2 作为 Agent 运行时。
- 工具边界与评测方法参考 HolmesGPT 与 AIOpsLab 的公开文档，未复制其代码。
