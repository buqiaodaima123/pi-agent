# PiOps Agent

面向微服务故障排查的**只读** AI 助手：接收监控告警与飞书请求，关联指标、日志、调用链和部署版本代码，输出有证据的诊断与下一步建议。

> 当前状态：**G0/G1 完成。G1 含完整 core 演练栈（25 容器）、Prometheus 告警规则 + Alertmanager、D04 补丁镜像与部署登记、程序化 oracle 与恢复循环；G2 已交付领域契约/迁移/队列/outbox（含 5 个 PostgreSQL 集成测试）。API、Worker、Pi 工具层尚未实现。**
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
| 告警链路 | Prometheus 规则 `DemoHighErrorRate`（frontend 5xx >10% / 3m）→ Alertmanager `piops-api` receiver；实测 firing 并在 AM 中 active |
| 实验控制器 | `lab/controller.ts`：`inject` 部署补丁并等待症状、`oracle` 四项独立断言、`recover` 回基线并登记部署 |
| D04 证据 | 日志 `attributes.error` 含 `42703`、gRPC GetProduct NOT_FOUND、schema 无 display_name、deployments 记录 sha/image |
| 环境验真 | `npm run lab:verify` → 7 项全过（日志 115,868 条、Jaeger 服务列表、告警规则、Alertmanager ready） |
| 已知缺口 | API 未实现，Alertmanager webhook 投递失败（告警仍 active）；`checkout`/`intl_checkout` workload 未实现（运行时显式退出）；Agent 工具层未实现 |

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

## 一页纸术语表（给不熟悉运维的读者）

把系统想成一个夜班工厂：

| 现实里的东西 | 工厂比喻 | 本项目里的名字 |
|---|---|---|
| 告警 | 火警铃 | Alertmanager / Prometheus 规则 |
| 指标 | 电表（一段时间一个数） | Prometheus（OTLP 推送） |
| 日志 | 监控录像里的文字记录 | OpenSearch，索引 `otel-logs-*` |
| 调用链 | 行车记录仪（一次请求经过哪些服务） | Jaeger（base_path `/jaeger/ui`） |
| 部署记录 | 施工记录（谁在什么时候改了什么） | 本应用 `deployments` 表 |
| 代码 | 施工图纸 | git 仓库 + 具体 revision |
| 数据库结构 | 仓库货架标签 | 业务库 `catalog.products` |
| Agent | 只许看、不许碰的夜班工程师 | Pi Agent + 9 个只读工具 |
| 一次排查 | 工程师写一份事故报告 | `analysis_runs` + `diagnoses` |
| 证据 | 报告里引用的录像时间点 | `evidence` 表（程序生成 ID） |
| 考试 | 故意制造故障看他判断得准不准 | D01–D08 开发案例 / T01–T12 保留案例 |
| 标准答案 | 考卷答案 | `gold`（案例配置里，Agent 看不到） |
| 教练示范动作 | 固定按 1→2→3 查 | SOP 基线（`bench/methods/sop.ts`） |

三个最容易混淆的词：

- **指标 / 日志 / 链路** 是三种不同角度的证据：电表看趋势、录像看原话、行车记录仪看请求路径。
- **诊断结论** 只有三种：`diagnosed`（找到根因）、`inconclusive`（证据不够）、`no_anomaly`（其实没坏）。"其实没坏"比"找到根因"更难，因为模型天生爱编答案。
- **SOP 基线** 不是另一个 AI，而是"同一个 AI + 固定查询顺序"，用来证明"让模型自由决定查什么"到底有没有用。

## 已知偏离（按方案记录）

1. **Alertmanager receiver** 使用 `host.docker.internal:3000`，而非容器网络地址；API 未容器化，G4 时改为服务名。
2. **指标间隔** 为 OTLP push 的约 60s（未改成 10s），告警窗口相应放宽到 3m/2m。
3. **Docker Hub 拉取**改用镜像站 `docker.m.daocloud.io`（本机 Hub 拉取失败），ghcr/quay 保持原样。
4. **product-catalog 内存**由 20M 提升到 256M（上游 20M 在 Windows 下会 CPU 99% 卡死）。
5. **D02 未通过（案例环境问题）**：`paymentUnreachable` 开关下仍观测到 payment 成功处理部分 Charge，导致模型看到混合证据而判 `inconclusive`。已定位为案例环境问题，不是模型能力问题；后续用真实停容器（T01）替代该场景。
6. **环境坑（已记录）**：Docker Desktop 长跑后 `com.docker.backend` 可能占用上万个 `Bound` socket，耗尽 Windows 临时端口，表现为 `ENOBUFS`（连 PG 和模型 API 都失败）。处理方式：`docker desktop restart`（容器会按 restart 策略回来，Dify 等用户栈需要手动再停）。

## G5 评测（首轮，5 个 T 案例）

### 方法

| 方法 | 定义 |
|---|---|
| `agent` | 模型自由决定查什么（当前主方案） |
| `no-code` | 同 agent，但关闭代码类工具，并隐藏部署记录里的源码映射 |
| `sop` | 固定顺序：指标 → 错误链路 → 单条链路 → 日志 → 部署 → 代码 → 数据库，最后让同一模型出结论 |

### 结果（每案例 2 次，5 案例 × 3 方法 = 30 次）

| 方法 | 命中 | 准确率 | 平均成本 | 平均耗时 |
|---|---|---|---|---|
| agent | 7/10 | 70% | $0.0069 | 79s |
| no-code | 10/10 | 100% | $0.0067 | 80s |
| sop | 3/10 | 30% | $0.0020 | 60s |

数据：`bench/results/combined-g5.jsonl`，报告：`bench/reports/combined-g5.md`。

### 关键发现

1. **SOP 最便宜但最不准（30%）**：payment/shipping 这些服务不产日志，固定流程查不到关键证据，只能判 inconclusive；T05（表锁）它甚至判成 no_anomaly。
2. **no-code 反而 100%**：关掉代码工具后，agent 不再被"代码看起来没问题/有问题"带偏，更依赖运行时证据；同时在 T07（正常）上不再过度诊断。
3. **agent 的主要失分是过度保守**：T07 两次都判 `inconclusive`（应为 `no_anomaly`），T01 一次把依赖不可达判成 `other`。

### 局限（诚实记录）

- 只覆盖 5 个 T 案例（方案要求 12 个），每案例 2 次（要求 3 次）；
- 单模型（deepseek-flash）、单环境、单日数据，结论不宜外推；
- T07 首轮因 oracle 窗口写成 15 分钟（把前一案例的残留算进来）全部准备失败，已修正为 3 分钟并重跑。

## G4 飞书（已真实验收）

### 配置

在 `.env` 中配置：

```bash
FEISHU_ENABLED=true
FEISHU_APP_ID=cli_xxx
FEISHU_APP_SECRET=xxx
FEISHU_ALLOWED_CHAT_IDS=oc_xxx   # 只响应这些群
FEISHU_ALERT_CHAT_ID=oc_xxx      # 告警结果自动推送到这里
```

启动：`npm run bot:feishu`（长连接，无需公网 IP）。

### 命令

| 命令 | 作用 |
|---|---|
| `排查 <service> [最近N分钟]` | 发起排查，默认最近 10 分钟 |
| `查询 <incidentId>` | 查看某次排查结论 |
| `取消 <runId>` | 请求取消排队/运行中的任务 |

### 验收记录（2026-11-18）

| 场景 | 结果 |
|---|---|
| 群里 @ 机器人 → 受理卡 → 结果卡 | ✅ 事件 `b00c3a2a`，28s，`diagnosed/schema_code_mismatch`，$0.0063 |
| Alertmanager 告警自动触发 | ✅ 事件 `98b18778`，结果卡自动进群 |
| 重复投递同一告警 | ✅ 第二次 `deduped=true`，复用同一 run，不重复跑模型 |
| 通知永久失败（无效 chat_id） | ✅ 标记 `failed`，attempts=1，未触发模型重跑 |
| 通知瞬态失败退避 | ✅ attempts 1→2 时等待 1s→6s（含 jitter），符合 1/5/15/60/180 节奏 |

### 已知限制

- 使用飞书**测试企业**：应用只在测试企业内可见，群必须属于同一企业；
- 机器人名称需在「应用能力 → 机器人 → 配置」里改，和「应用名称」是两个字段；
- 长连接偶发 DNS 抖动（`getaddrinfo ENOTFOUND`）会自动重连，不影响通知发送（HTTP 走 IPv4）。

## G3 案例进度

| 案例 | 类型 | 状态 |
|---|---|---|
| D04 | 代码/库结构不匹配 | ✅ 真实模型诊断为 `schema_code_mismatch` |
| D06 | 正常（没坏） | ✅ 判 `no_anomaly` |
| D07 | 故障但日志/链路/DB 不可读 | ✅ 判 `inconclusive` |
| D01 | 支付拒付（paymentFailure=100%） | ✅ 判 `diagnosed / other`（422，仅 gold 用户等级受影响） |
| D03 | 国际运费慢 5 秒（intlShippingSlowdown） | ✅ 判 `diagnosed / dependency_latency` |
| D05 | 商品库表锁（productCatalogLockContention） | ✅ 判 `diagnosed / database_lock` |
| D08 | 已迁移 + 补丁版本运行正常 | ✅ 判 `no_anomaly` |
| D02 | 支付不可达（paymentUnreachable） | ⚠️ 未通过：模型判 `inconclusive`。案例环境存在混合证据（checkout 的 Charge 失败，但 payment 仍处理了部分 Charge），待查第二调用源；不影响 G5 的 T 类案例（T01 用真实停容器，语义更干净） |

## 致谢与来源

- [OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo) 3.1.0（Apache-2.0）作为演练业务应用。
- [Pi](https://github.com/earendil-works/pi) 1.5.2 作为 Agent 运行时。
- 工具边界与评测方法参考 HolmesGPT 与 AIOpsLab 的公开文档，未复制其代码。
