# PiOps Agent

面向微服务故障排查的**只读** AI 助手：接收监控告警与飞书请求，关联指标、日志、调用链、部署版本与数据库状态，输出**带证据**的诊断与下一步建议。

> 只读：所有工具都是查询类，不执行任何修复动作；诊断结论必须能追溯到具体证据。

## 项目状态

| 阶段 | 内容 | 状态 |
|---|---|---|
| G1 | OpenTelemetry Demo 3.1.0 演练栈、告警链路、故障注入与恢复 | ✅ |
| G2 | 领域契约、PostgreSQL 迁移、队列/租约/outbox、API | ✅ |
| G3 | 开发案例 D01–D08（7 通过 / D02 记为案例环境问题）、SOP 基线 | ✅ |
| G4 | 飞书长连接、命令、受理/结果卡片、告警自动推送、通知重试 | ✅ 真实验收 |
| G5 | 三方法评测（agent / no-code / sop），5 个 T 案例 × 2 次 | ✅ 首轮 |
| G6 | Dockerfile、compose、演示与文档 | ✅ |

## 能力

- **事件入口**：Alertmanager webhook、飞书群 @ 机器人、REST API
- **持久化执行**：SKIP LOCKED 领取、租约 fencing、attempts、事务性 outbox（1/5/15/60/180s 退避）
- **只读工具**（9 个）：指标、日志、链路、部署、代码检索/读取/diff、数据库 schema/锁
- **证据优先诊断**：至少 2 条互补证据、必须有运行时证据、窗口/服务/引用校验；三态结论 diagnosed / inconclusive / no_anomaly
- **预算**：16 次数据工具、2 次提交、8 次模型请求、180 秒截止
- **飞书**：命令解析、受理卡、结果卡、白名单、失败重试不重跑模型

## 快速开始（本机）

```bash
npm ci
cp .env.example .env          # 填 DATABASE_URL / API_BEARER_TOKEN / DEEPSEEK_API_KEY / FEISHU_*
npm run pg -- start           # 本地 PostgreSQL 127.0.0.1:5432（免安装二进制）
npm run pg -- create-db       # 首次
npm run db:migrate
npm run seed:deployments      # 登记基线部署
npm run lab:up                # 25 容器演练环境 + 告警
npm run api &
npm run worker &
npm run bot:feishu &
```

## Docker 部署

应用三件套（api / worker / bot）打成一个镜像，连宿主机数据库与 demo 网络：

```bash
docker network create piops-demo-net 2>/dev/null || true
docker compose -f infra/compose.app.yaml up -d --build
curl -s http://127.0.0.1:3000/health/ready
```

- worker 以只读方式挂载仓库（代码工具需要 git 历史），工作目录 /app/repo
- 容器内通过 host.docker.internal 访问宿主机的 PostgreSQL / Prometheus / OpenSearch / Jaeger
- 镜像**不含 git**（构建环境拉取 Debian 包失败），因此容器内 worker 的代码类工具不可用；代码检索请用本机 worker，或在容器内使用 no-code 方法。API 与飞书机器人不受影响。

## 5 分钟演示

```bash
# 1. 注入"代码先行、迁移未执行"的故障
node --import tsx lab/controller.ts inject --case=D04

# 2. 发起一次排查（或直接在飞书群 @ 机器人）
node --import tsx scripts/demo.ts          # 等价于在飞书群 @ 机器人

# 3. 查看结论（或看飞书结果卡）
node --import tsx scripts/incident-show.ts <incidentId>

# 4. 恢复
node --import tsx lab/controller.ts recover --case=D04
```

## 评测摘要（G5 首轮）

| 方法 | 命中 | 准确率 | 平均成本 | 平均耗时 |
|---|---|---|---|---|
| agent | 7/10 | 70% | $0.0069 | 79s |
| no-code | 10/10 | 100% | $0.0067 | 80s |
| sop | 3/10 | 30% | $0.0020 | 60s |

详见 bench/reports/combined-g5.md 与下文「G5 评测」。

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

## 可靠性与取消（已实测）

| 场景 | 结果 |
|---|---|
| 同一告警 **100 次并发**重复投递 | 1 个事件、1 个 run、99 次 `deduped=true`、receipt `delivery_count=100` |
| **2 个 worker** 并发消费 | 5 条 run 均为 1 条 diagnosis、1 条 final outbox（已发送），无重复提交 |
| **取消运行中任务** | 运行中 202 → 15 秒内 `cancelled`，diagnosis 0 条（agent 被中断，不再产出结论） |
| **杀掉 worker 后重启** | 任务被回收重跑（attempts=2），最终 `completed`，仍只有 1 条 diagnosis |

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

### 案例覆盖（2026-11-18 冻结）

T01–T12 已按方案 §13.1 全部定义；agent 单次验证的有效结果是 **7 个通过、1 个保守未完成、2 个夹具无效、1 个待重跑、1 个未跑**。为避免把夹具问题算成模型失败，评测分母只取有效案例。

| ID | 构造 | 结果 | 有效性 |
|---|---|---|---|
| T01 | 停 payment 容器 | 1/2 通过 | ✅ 有效 |
| T02 | 停 quote 容器 | 均 `inconclusive` | ⚠️ 保守未完成（超时无 error span） |
| T03 | shipping 10s + 混合地址 | 未跑新构造 | ⚠️ 无数据 |
| T04 | 外部事务持表锁 | 准备失败 | ❌ 夹具无效（锁未稳定持有） |
| T05 | marketing_title 补丁 | ✅ `schema_code_mismatch` | ✅ 有效 |
| T06 | payment 地址错误 | ✅ `dependency_unavailable` | ✅ 有效 |
| T07 | T05 + 无关 payment 发布 | ✅ 未归因 payment | ✅ 有效 |
| T08 | T05 恢复后旧错误残留 | 不通过 | ❌ 夹具无效（冷启动尾巴） |
| T09 | 数据源不可读 | ✅ `inconclusive` | ✅ 有效 |
| T10 | 源码映射未知 | ✅ 定位缺列、未编造 commit | ✅ 有效 |
| T11 | T01 + 日志超时 | ✅ 披露缺失仍定位 payment | ✅ 有效 |
| T12 | 正常窗口 | `inconclusive` | ⚠️ 待按新窗口重跑 |

**冻结声明**：本轮到此为止，不再逐案例调夹具。T02 记为"保守未完成"，T04/T08 记为"夹具无效、不计入分母"，T03/T12 记为"未完成验证"。

### 局限（诚实记录）

- 只覆盖 5 个 T 案例（方案要求 12 个），每案例 2 次（要求 3 次）；
- 单模型（deepseek-flash）、单环境、单日数据，结论不宜外推；
- T07 首轮因 oracle 窗口写成 15 分钟（把前一案例的残留算进来）全部准备失败，已修正为 3 分钟并重跑。
- SOP 基线固定按 severity=ERROR 查日志，会漏掉 payment 的 warn 级关键证据，因此 30% 是**偏低的**；这条差异未修正，报告中已注明。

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
| 查询命令 | ✅ `查询 b00c3a2a` 返回结果卡 |
| 追问命令 | ✅ `追问 b00c3a2a ...` 新建 run `9617a8a1`，completed，1 条 diagnosis |
| 取消命令 | ✅ `取消 10ff04af` 后 run 状态 `cancelled`、diagnosis 0 条 |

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
