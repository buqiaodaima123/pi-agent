# PiOps Agent

PiOps 是一个基于 Pi Agent SDK 的运维排障助手。它接收 Alertmanager 告警、飞书群内的排查请求或 REST API 创建的事件，在指定时间窗内查询指标、日志、调用链、部署版本、源码和数据库状态，生成带证据引用的结构化诊断。可以在 Web 工作台查看排查过程，也可以通过飞书接收诊断卡片。

- **自主排查**。一个任务由一个 Agent 调查。Agent 根据候选假设、已有证据和审核缺口选择下一步查询。
- **证据和结论**。取证记录包含来源、服务和时间窗。结论分为已定位（`diagnosed`）、证据不足（`inconclusive`）和未发现异常（`no_anomaly`）。
- **执行约束**。只读工具受服务和数据范围约束，模型请求、Token、工具调用和执行时间均受预算限制。修复建议由人决定是否执行。

## 快速开始

需要 **Node.js 22.19.0 或更高版本**、npm、Git 和一个独立的 PostgreSQL 数据库。运行完整 OpenTelemetry Demo 或使用下面的容器示例还需要 Docker Engine 和 Docker Compose。

在项目根目录用 PowerShell 初始化环境。快速开始沿用示例中的 `LLM_MODE=mock` 和 `FEISHU_ENABLED=false`，用于验证 API 受理、任务入队和工作台。

```powershell
npm ci
if (!(Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
```

首次使用可以启动一个本地 PostgreSQL 容器。已有 PostgreSQL 时，创建独立的 `piops` 数据库，然后填写 `.env` 的 `DATABASE_URL`。下方使用的是本地开发账户。

```powershell
docker run -d --name piops-db -p 127.0.0.1:5432:5432 -e POSTGRES_USER=piops -e POSTGRES_PASSWORD=piops -e POSTGRES_DB=piops postgres:18.4
```

确认 PostgreSQL 已就绪，修改 `.env` 中的 `API_BEARER_TOKEN` 和 `ALERT_WEBHOOK_TOKEN`，然后运行迁移并启动 API。

```powershell
npm run db:migrate
npm run api
```

另开终端启动 Web 工作台。

```powershell
npm run web
```

在浏览器打开工作台，输入 `API_BEARER_TOKEN`。API 默认使用 `3000` 端口，就绪接口会报告应用数据库连通性和遥测映射状态。 [Web 工作台](http://127.0.0.1:5173) · [API 就绪检查](http://127.0.0.1:3000/health/ready)

通过 API 创建演示事件，再用返回的 `incidentId` 查询它。

```powershell
npm run demo -- product-catalog
npm run incident:show -- --id '替换为返回的 incidentId'
```

也可直接在工作台查看事件。这个步骤验证事件受理和任务入队，任务会等 Worker 领取。无需模型密钥即可运行 `npm run smoke`，验证脚本化的 Pi Agent 工具调用。

## 连接真实模型和运维数据

### 模型与 Worker

将 `LLM_MODE` 设置为 `live`，在 `.env` 中填写当前供应商支持的 `LLM_MODEL`。选择 `LLM_PROVIDER=anthropic` 时配置 `ANTHROPIC_API_KEY`，选择 `LLM_PROVIDER=deepseek` 时配置 `DEEPSEEK_API_KEY`。凭证保存在本地环境中。使用 DeepSeek V4 时可运行 `npm run tokenizer:prepare` 准备用于输入估算的词表。

配置数据源并重新启动 API 后，在单独的终端运行 `npm run worker` 消费任务，再用 `npm run demo -- product-catalog` 创建排查请求。真实模型诊断可以在工作台中查看进度、假设、证据和结论。源码取证需要本地代码仓库中存在与部署记录对应的 Git 提交。

运行编译产物时，先执行 `npm run build`，再用 `npm start -- api` 和 `npm start -- worker` 分别启动两个进程。

### OpenTelemetry Demo

可连接符合项目遥测映射的数据源，也可使用仓库提供的本地演练环境。首次使用演练环境时，将锁定的 Demo 版本克隆到 `vendor/opentelemetry-demo`。 [遥测映射](config/telemetry-mapping.json)

```powershell
git clone --branch 3.1.0 https://github.com/open-telemetry/opentelemetry-demo.git vendor/opentelemetry-demo
npm run lab:prepare
npm run lab:up -- full
npm run seed:deployments
```

`lab:prepare` 会核对 Demo 提交与 [版本锁](config/versions.lock.json) 是否一致。Prometheus、OpenSearch 和 Jaeger 的地址可沿用 `.env.example`。要查询 Demo 商品库，将 `BUSINESS_DB_READONLY_URL` 设置为 `postgres://astronomy_user:astronomy_password@127.0.0.1:5433/astronomy_db?sslmode=disable`。接入其他环境时为业务库配置专用只读凭证。手动演练容器状态或历史锁等待时，在故障发生前另开终端运行 `npm run lab:collect-evidence`。

演练环境通过 Prometheus 对 `frontend` 的 5xx 比例和 P95 延迟产生告警。要启用告警入站，将 `ALERT_WEBHOOK_TOKEN` 写入 Alertmanager 的本地挂载文件。API 需能从 Docker 容器访问，仓库配置中的地址为 `host.docker.internal:3000`。

```powershell
node --env-file=.env -e "const fs = require('node:fs'); const token = process.env.ALERT_WEBHOOK_TOKEN; if (!token) throw new Error('Missing ALERT_WEBHOOK_TOKEN'); fs.mkdirSync('work/lab', { recursive: true }); fs.writeFileSync('work/lab/alertmanager-token', token)"
docker compose -f infra/compose.piops.yaml up -d alertmanager
npm run lab:verify
```

演练结束后，在各终端用 Ctrl+C 停止本地进程。用 `npm run lab:down` 停止 Demo 并保留数据卷，用 `docker compose -f infra/compose.piops.yaml down` 停止 Alertmanager。如果使用了快速开始创建的 PostgreSQL 容器，可以用 `docker stop piops-db` 停止它，下次用 `docker start piops-db` 启动。

### 飞书

将 `FEISHU_ENABLED` 设置为 `true`，填写 `FEISHU_APP_ID`、`FEISHU_APP_SECRET` 和逗号分隔的 `FEISHU_ALLOWED_CHAT_IDS`。在飞书应用中启用机器人、订阅 `im.message.receive_v1` 长连接事件并将机器人加入白名单群。若要把默认告警通知发往指定群，填写白名单内的 `FEISHU_ALERT_CHAT_ID`。在 Worker 运行时，另开终端执行 `npm run bot:feishu`。

| 群内命令 | 用途 |
| --- | --- |
| `排查 product-catalog 最近10分钟` | 创建排查请求，省略时间时默认最近 10 分钟 |
| `查询 <事件编号>` | 查看排查状态或结论 |
| `追问 <事件编号> <问题>` | 在同一事件下创建一次新的排查 |
| `取消 <任务编号>` | 请求取消排队中或执行中的任务 |

## 工作原理

```mermaid
flowchart LR
    Input["Alertmanager / 飞书 / REST API"] --> Queue[("PostgreSQL 事件与任务队列")]
    Queue --> Worker["Worker 领取任务"]
    Worker --> Agent["Pi Agent 与诊断约束"]
    Agent <-->|"查询与返回证据"| Tools["只读取证工具"]
    Agent --> Review["诊断审核"]
    Review --> Result[("PostgreSQL 诊断与 Outbox")]
    Result --> Web["API / Web 工作台"]
    Result --> Bot["飞书 Bot"]
```

1. **接入与调度**。系统持久化事件，并按需创建带固定观察窗口的任务。Worker 从 PostgreSQL 队列领取任务，通过租约和心跳维持执行权。租约回收后，旧执行者无法提交结果。
2. **调查与审核**。Agent 用只读工具验证假设，标注支持证据和反证。运行中会把关键证据、审核缺口和剩余预算反馈给 Agent。最终审核检查根因是否有直接证据、独立佐证及已妥善处理的关键反证。
3. **结果与通知**。诊断、任务完成状态和所需的最终通知在同一事务中保存。飞书 Bot 从 Outbox 领取待发消息并按退避策略重试。告警是否恢复、排查是否完成、通知是否送达可以分别查看。

演练入口使用 `lab` 环境，实际可查内容取决于登记的服务、依赖、部署版本和数据源覆盖范围。 [服务注册与白名单](config/services.json) · [资源上限](config/budgets.json)

## REST API

除健康检查外，管理接口使用 `Authorization: Bearer <API_BEARER_TOKEN>`。Alertmanager Webhook 使用单独的 `ALERT_WEBHOOK_TOKEN`。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /health/live`、`GET /health/ready` | 进程存活和应用就绪状态 |
| `POST /v1/incidents` | 创建事件。需要 `Idempotency-Key` 请求头 |
| `GET /v1/incidents`、`GET /v1/incidents/:id` | 列出事件或查看事件、任务与通知 |
| `GET /v1/runs/:id` | 查看任务状态、诊断与调查记录 |
| `GET /v1/runs/:id/events`、`GET /v1/runs/:id/stream` | 读取排查事件或通过 SSE 跟踪进度 |
| `GET /v1/evidence/:id` | 查看诊断引用的证据 |
| `POST /v1/incidents/:id/followups` | 提交后续问题并创建排查任务 |
| `POST /v1/runs/:id/cancel` | 取消任务或请求中止正在进行的任务 |
| `POST /v1/webhooks/alertmanager` | 接收触发与恢复告警 |

如果 API 使用其他端口，运行演示脚本前设置 `PIOPS_API_URL`，启动 Vite 前在终端设置 `PIOPS_WEB_API`。 [完整的创建事件请求](scripts/demo.ts)

## 测试与评测

```text
npm test
npm run test:contract
npm run build
npm run web:build
```

真实遥测后端不可达时，契约测试会跳过对应的数据源用例。运行 `npm run test:integration` 前，将 `PIOPS_TEST_DATABASE_URL` 设置为专用测试库的连接地址。集成测试会运行迁移并清空相关测试表。Web 构建产物位于 `dist/web`。

以下命令在本地 Demo 验证支付不可用、国际配送延迟和数据库锁等待。

```powershell
npm run bench:reachability -- --cases=T01,T03,T04
npm run bench:run -- --cases=T01,T03,T04 --methods=sop,agent-plain,agent-previous,agent-review --repeats=1
npm run bench:score -- --stdout
```

第一条命令在无模型的情况下检查真实数据源、工具和诊断审核。第二条命令要求 `LLM_MODE=live`，先做低成本模型预检，再让各组使用同一次故障和同一观察窗口。输出位于 `bench/results/`，供应商余额或可用性导致的阻塞单独记录。两条命令都会在 Demo 内注入并恢复故障。增加 T05（商品库缺列）前，需要准备 [案例定义](lab/cases.ts) 中指定的补丁镜像和源码提交。

## 目录

| 路径 | 内容 |
| --- | --- |
| [`src/agent/`](src/agent/) | Pi Agent 运行、上下文、预算和证据审核 |
| [`src/tools/`](src/tools/) 与 [`src/adapters/`](src/adapters/) | 只读工具、范围约束和数据源适配 |
| [`src/api/`](src/api/)、[`src/queue/`](src/queue/) 与 [`src/feishu/`](src/feishu/) | 接口、任务调度和飞书收发 |
| [`migrations/`](migrations/) | PostgreSQL 数据库迁移 |
| [`web/`](web/) | React 运维工作台 |
| [`lab/`](lab/)、[`infra/`](infra/) 与 [`bench/`](bench/) | Demo 环境、故障演练和对照评测 |
