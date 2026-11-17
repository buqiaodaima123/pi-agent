# PiOps Agent

面向微服务故障排查的**只读** AI 助手：接收监控告警与飞书请求，关联指标、日志、调用链和部署版本代码，输出有证据的诊断与下一步建议。

> 当前状态：**G0 完成；G2 的领域契约、迁移、队列与 outbox 已实现并在本地 PostgreSQL 16.10 上通过 5 个集成测试；G1 已启动最小演练环境（product-catalog + otel-collector + prometheus + jaeger + opensearch），指标与链路已实测到真实数据，应用日志管道未打通、D04 尚未注入。**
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
| 本地数据库 | 免安装 PostgreSQL 16.10（`work/pg`，仅监听 127.0.0.1:5432），`npm run pg -- init/start/create-db` 管理 |
| 迁移验证 | `npm run db:migrate` 在真实库执行 `001_init.sql`，12 张表建立成功 |
| 集成测试 | `npm run test:integration` → **5 passed**（重复投递只建 1 个 run、attempt 写入、旧 token heartbeat 失败、finish 原子性 + 旧 lease 拒绝、outbox 领取发送、回收幂等） |
| 测试汇总 | `npm test` → **22 passed** |
| 演练环境（最小集） | `npm run lab:up` 启动 product-catalog/otel-collector/prometheus/jaeger/opensearch/flagd/astronomy-db；`lab/probe-product.ts` 真实 gRPC 调用返回 10 个商品 |
| 遥测实测 | `lab/telemetry-probe.ts`：Prometheus 1460+ series（`http_server_request_duration_seconds_*`）、Jaeger 服务列表含 product-catalog、OpenSearch 索引 `otel-logs-*` |
| 已知缺口 | 应用日志未进 OpenSearch（当前只有 `otelcol-contrib` 自身日志）；完整 core 栈需约 3GB，与用户已有 Dify/deer-flow 叠加时内存不足 |

## 未完成 / 未验证（明确标注）

- **Docker engine 未运行**：Demo 未启动，`lab:up/verify/down` 未实现；三种遥测探针未执行。
- **数据库仅本地验证**：迁移与集成测试跑在 `work/pg` 的单机实例上，未在容器化/多实例部署下验证。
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

# 本地 PostgreSQL（免安装二进制，已放在 work/pg）
npm run pg -- start       # 启动 127.0.0.1:5432
npm run pg -- create-db   # 首次创建 piops 库
npm run db:migrate        # 建表
PIOPS_TEST_DATABASE_URL=postgres://piops:piops@127.0.0.1:5432/piops npm run test:integration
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
lab/           doctor、prepare、smoke、lock-versions、pg（本地数据库管理）
scripts/       db-migrate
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
