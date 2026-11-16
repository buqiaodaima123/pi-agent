# Pi Agent Book 精读笔记 · 一个生产级 Agent 是怎么写出来的

> 来源：<https://dg-ai-notes.pages.dev/>（作者「冬瓜」，基于 Pi v0.80.2 源码，共 17 篇：10 章源码精读 + 7 章实战）。
> 本文是可复用的技术提炼，不是原文搬运；原文每章末尾都带「源码行号索引」，要落地时对着行号看。
> 抓取的全文纯文本在 `notes/*.txt`，原始 HTML 在 `notes/raw/`。

---

## 0. 一句话结论

Pi 的做法可以概括成：**极小的内核 + 明确的边界 + 一切错误/差异都在边界上被翻译成「数据」而不是「异常」**。

- 内核：一个十几行就能写完的 ReAct 循环（调模型 → 有 toolCall 就执行 → 结果喂回去）。
- 边界一：模型方言 ↔ 统一事件流（12 种事件），错误编码进流里，永不 throw。
- 边界二：Agent 内部消息 ↔ LLM 协议消息（`convertToLlm`），自定义消息在最后一刻被拍扁。
- 边界三：工具异常 ↔ `isError: true` 的 ToolResultMessage，错误是给模型看的反馈，不是给框架的终止信号。
- 边界四：观察（subscribe 广播）与决策（`pi.on` 拦截）物理分离成两条管道。

---

## 1. 书的整体结构

| 轨道 | 章节 | 讲什么 |
|---|---|---|
| I 源码学习 | ch01 开篇 | Pi 的三个身份：编码工具 / 教材 / SDK；「减法哲学」 |
| | ch02 三层架构 | 包依赖方向、类型递进（Tool → AgentTool → ToolDefinition） |
| | ch03 Agent Loop | Trace/Turn、stopReason、steering / followUp、并行三阶段 |
| | ch04 模型调用 | 路由器 + 事件协议 + 30 家翻译器 |
| | ch05 工具系统 | 五步管道、错误即消息、Operations 抽象 |
| | ch06 消息系统 | 两层消息、`convertToLlm`、声明合并 |
| | ch07 事件驱动 | 两条管道：subscribe（不等）/ pi.on（等 + 读返回值） |
| | ch08 上下文工程 | 截断、系统提示词拼装、技能懒加载 |
| | ch09 上下文压缩 | 阈值、切点、六段摘要、增量更新 |
| | ch10 会话管理 | 树（DAG）、append-only、`leafId`、JSONL |
| II 实战上手 | pr01–pr07 | 部署 → 读第一个 Agent → 模型配置 → 系统提示词 → 自定义工具 → 事件钩子 → 封装上线 |

作者刻意「不做 API 字典，只做机制地图」，因为「以前是为了自己写，现在更多是为了驾驭 AI 写」。

---

## 2. 定位与设计哲学（ch01）

Pi 是终端编码 Agent 外壳（Mario Zechner 作，TypeScript，MIT）。作者给的关键数字（v0.80.2）：

- 4 个核心包：`pi-ai` / `pi-agent-core` / `pi-coding-agent` / `pi-tui`（另有实验性 `pi-orchestrator`）。
- 4 个核心工具 read / write / edit / bash，加 3 个辅助 grep / find / ls（后三个内置但不默认激活）。
- 静态系统提示词约 90 个英文词，运行时拼上 tools/skills/contextFiles 后约 200–400 词；系统提示词 + 工具定义合计 **不到 1000 token**。
- 35 个 KnownProvider（去重约 27 个品牌）；4 种运行模式：交互 TUI / print-JSON / RPC / SDK。

「What we didn't build」是一份反面宣言，每条舍弃都配了替代方案：

| 不做 | 理由 | 替代 |
|---|---|---|
| MCP | 会话开始就灌 13,700+ token 的工具描述 | 带 README 的 CLI 工具，按需读 |
| 子 Agent | 增加复杂度、降低可观察性 | tmux 多实例 / 扩展 |
| 权限弹窗 | 弹窗疲劳 → 安全表演 | 容器隔离 / 50 行扩展做审批 |
| 计划模式 | 写到 markdown 文件更持久 | `plan.md` |
| 后台 bash | tmux 已解决 | tmux |
| 内置待办 | TODO.md 更灵活 | markdown / 扩展 |

五根定制杠杆：扩展（热重载、能改工具/命令/快捷键/事件/TUI）、技能（渐进式披露，平时 0 token）、提示词模板、主题、Pi Package（npm/git 分发）。作者的论断：**「极简核心 + 强杠杆」比「整车 + 配置项」更可驾驭**。

---

## 3. 三层架构：真正的规则是「依赖方向单向」（ch02）

```
pi-coding-agent   知道怎么写代码（工具/扩展/CLI/持久化）
      ↑
pi-agent-core     知道怎么跑 Agent（循环/状态/事件/压缩）
      ↑
pi-ai             知道怎么调模型（统一 API/流式/35 家适配）
      ↑
pi-tui            正交的终端 UI 库（只依赖 marked + get-east-asian-width）
```

- `coding-agent` 的 package.json **同时**依赖 `pi-agent-core` 和 `pi-ai`——不是「隔层调用」被打破，而是基础类型（Message / Model / ImageContent）必须只有一处定义。
- 规则只有一条：**底层代码里不能出现任何对上层的 import**。判据是「去掉上层，这层还能不能跑」。
- 类型递进：`Tool{name,description,parameters}` → `AgentTool extends Tool{label,prepareArguments,execute,executionMode}` → `ToolDefinition{+ctx, promptSnippet, renderCall, renderResult}`。每层只加本层关心的事，底层可独立发布。
- 桥接：`wrapToolDefinition()` 用闭包把 `ExtensionContext` 注入成第 5 个参数，Agent Loop 永远不知道它存在。

三个可复用方法：依赖漏斗分层法、类型递进扩展（联合类型 `|` + `extends`，不改底层）、可独立使用测试（临时移除上层依赖看能否编译通过）。

---

## 4. Agent Loop：内核 + 两层叠加（ch03）

### 4.1 三个概念必须先分清

- **Trace**：一次 `agent_start` 到 `agent_end`，含多个 Turn。
- **Turn**：**一次模型调用 + 这次调用触发的全部工具执行**，由一对 `turn_start`/`turn_end` 包裹。
- **停止规则**：不是模型说「我做完了」，而是**我们规定「你这次输出里没有 toolCall，就当你做完了」**。

### 4.2 stopReason 的五个值，两个来源

模型 API 真正返回：`toolUse` / `stop` / `length`；框架流式层在 catch 里注入：`error` / `aborted`（`output.stopReason = signal.aborted ? "aborted" : "error"`）。

真正的循环条件不是 `stopReason === "toolUse"`，而是：

```ts
hasMoreToolCalls = toolCalls.length > 0 && !executedToolBatch.terminate; // 见 agent-loop.ts:202-216
while (hasMoreToolCalls || pendingMessages.length > 0) { ... }
```

即：`length` 截断但带 toolCall 仍会执行工具；一批工具全部 `terminate: true` 也会停（**是 every 不是 some**）。

### 4.3 骨架（内核 vs 叠加）

```ts
async function runLoop(...) {
  let pendingMessages = (await config.getSteeringMessages?.()) || []; // 首次 steering 检查，在进循环前

  while (true) {                        // 叠加2：外层 followUp 续命
    let hasMoreToolCalls = true;
    let firstTurn = true;               // 首轮 turn_start 已在 runAgentLoop 入口发过

    while (hasMoreToolCalls || pendingMessages.length > 0) {   // 叠加1：steering 也驱动循环
      if (!firstTurn) emit({ type: "turn_start" });
      firstTurn = false;

      // A 注入 pendingMessages（steering）
      // B 调 LLM：transformContext → convertToLlm → streamSimple → 流式原地替换
      // C stopReason 是 error/aborted → 发 turn_end + agent_end 直接 return（不检查 followUp）
      // D 执行工具（并行/串行）
      // E emit turn_end
      // F prepareNextTurn → shouldStopAfterTurn → 再次取 steering
    }

    const followUpMessages = (await config.getFollowUpMessages?.()) || [];
    if (followUpMessages.length > 0) { pendingMessages = followUpMessages; continue; }
    break;
  }
}
```

### 4.4 流式「原地替换」

`start` 时把空壳 push 进 `context.messages`；每个 `*_delta` 事件里 `context.messages[last] = event.partial`；`done` 时用最终消息覆盖。数组长度不变，最后一条在「长大」——UI 靠 `message_update` 逐字渲染。每圈重建 `llmContext` wrapper 不会破坏 prompt cache（Anthropic 按字节做前缀匹配）。

### 4.5 工具批次：一票否决 + 三阶段

- 只要本批有一个工具声明 `executionMode: "sequential"`，**整批串行**（判断冲突太难，宁可多等）。
- 并行模式三阶段：**准备顺序**（复制/验证/beforeToolCall 可能有副作用）→ **执行并行**（只有 `tool.execute`）→ **事件有序**（`end` 按完成顺序，`result` 按调用顺序，保证模型看到的上下文顺序正确）。
- 内置 7 个工具都没声明 executionMode（默认 parallel），Edit 靠工具内部的 `withFileMutationQueue` 做第二道防线。

### 4.6 两个干预机制别搞混

| | steering | followUp |
|---|---|---|
| 检查时机 | 进循环前 + 内层每圈结尾 | 内层循环全部结束后 |
| 语义 | 紧急插队 | 排队等叫号 |
| 场景 | 用户中途补充指令 | 系统追加「顺便跑个测试」 |

`prepareNextTurn` 可在每轮之间换 model / context / thinkingLevel（如简单问题用 Haiku，发现要改很多文件就切 Opus）；`shouldStopAfterTurn` 是产品层安全阀（上下文快满、达到最大 Turn 数）。

> 作者反复强调：**内核是通用法则，steering/followUp 是产品选择**。剥掉叠加，最简 Loop 只有十几行。

---

## 5. 模型调用层：协议 > 继承（ch04）

### 5.1 三层

1. **统一入口**：`stream(model, context)` = `resolveApiProvider(model.api).stream(...)`，就两步——查表、派活。注册表 `BUILTIN_APIS` 是 `[api 名, 翻译器]` 数组，目前 10 种 API 翻译器（含 1 个 images 专用）。
2. **事件协议**：所有翻译器必须吐 12 种 `AssistantMessageEvent`：`start` + 文本/思考/工具调用各「start → delta… → end」+ `done` / `error`。每个事件都带 `partial: AssistantMessage` 完整快照。
3. **翻译器**：五步骨架——建客户端 → 构建请求参数 → 发请求 → 处理响应流 → 发终止事件。**错误不抛，push 一个 error 事件**；终止原因映射成统一术语（`end_turn → stop`、`tool_use → toolUse`）。

`StreamFunction` 是整个抽象的「宪法」：`(model, context, options?) => AssistantMessageEventStream`，输入相同、输出相同、错误不抛异常。

### 5.2 同一句话四种长相

`{role:"user", content:[{type:"text"...}]}`（Anthropic） vs `content:"..."` + 独立 `role:"tool"`（OpenAI） vs `parts:[{text}]`（Gemini） vs 无 type 字段的 `content:[{text}]`（Bedrock）。四个差异维度：消息格式、流式传输（Anthropic 要自己解析 SSE，OpenAI SDK 给结构化 chunk）、思考模式、缓存控制。

### 5.3 统一枚举 + 每家映射表

- `ThinkingLevel`：`off/minimal/low/medium/high/xhigh` → 1024 / 2048 / 8192 / 16384 / 模型最大值。上层只说 `reasoning:"high"`，每家翻译器查自己 Model 的 `thinkingLevelMap`。不支持时 `clampThinkingLevel()` **先向上找（多想比少想安全），找不到再向下**。
- `CacheRetention`：`none/short/long`，四家四种协议——Anthropic 贴 `cache_control` 便签（system 末尾 + 最后一个 tool + 最后一条 user 的 rolling 打点，最多 4 个 breakpoint）；Bedrock 插独立 `cachePoint` 路标；OpenAI Responses 只带 `prompt_cache_key: sessionId` 让后端自己匹配；OpenAI 兼容厂商直接抄 Anthropic 协议（`cacheControlFormat: "anthropic"`）。
- 缓存命中的 token 约为输入价 1/10，200K 历史能省约 90% 输入成本。
- 溢出处理：`isContextOverflow()` 三重检测（错误消息模式、token 数对比、输出为空 + `length`）。

---

## 6. 工具系统：不是「调个函数」（ch05）

### 6.1 五步管道

```
ToolCall → prepareArguments（兼容模型怪癖，如把字符串化数组解析回数组）
         → validateToolArguments（TypeBox 运行时校验）
         → beforeToolCall（产品层拦截，返回 {block:true, reason}）
         → tool.execute（带 signal + onUpdate，onUpdate 用 acceptingUpdates 闸门防孤儿回调）
         → afterToolCall（可改 content/details/isError/terminate，字段级覆盖）
         → ToolResultMessage
```

### 6.2 错误即消息

6 种失败（工具未找到 / prepareArguments 抛错 / 校验失败 / 被拦截 / execute 抛错 / afterToolCall 抛错）全部收敛成同一种产物：`isError: true` 的 ToolResultMessage，绝不穿透循环。

```ts
// agent-loop.ts:628-669
try {
  const result = await prepared.tool.execute(id, args, signal, (partial) => {
    if (!acceptingUpdates) return;
    updateEvents.push(/* emit tool_execution_update */);
  });
  acceptingUpdates = false;
  await Promise.all(updateEvents);   // 进度事件先发完
  return { result, isError: false };
} catch (error) {
  acceptingUpdates = false;
  await Promise.all(updateEvents);   // 保证不乱序
  return { result: createErrorToolResult(error.message), isError: true };
} finally { acceptingUpdates = false; }
```

**两层错误处理的分工**：工具内部主动识别已知错误、包装成「为什么错 + 怎么改」（Read 附总行数 `Offset 200 is beyond end of file (100 lines total)`；Bash 把已输出内容 + 超时秒数/退出码打包）；框架兜底只搬运 `error.message`，不统一涂色。原则：**具体的错误描述 = 给模型的修复提示**。

### 6.3 Operations 抽象

每个工具只声明自己需要的最小接口（`ReadOperations{readFile, access}`、`GrepOperations{isDirectory, readFile}`……），不直接调 `fs` / `child_process`。于是测试可 Mock、远程可 SSH、容器可换实现，工具代码一行不改。

---

## 7. 消息系统：两层消息（ch06）

- **外层 `Message`** 只有 3 种：`UserMessage` / `AssistantMessage` / `ToolResultMessage`。Assistant 的 content 是 `TextContent | ThinkingContent | ToolCall` 数组，带 `api/provider/model/usage/stopReason` 和必须原样回传的 `*Signature`；ToolResult 靠 `toolCallId` 回连，`details` 只给 UI。
- **内层 `AgentMessage`** 是超集：`type AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages]`。核心包里 `CustomAgentMessages` 是空接口，coding-agent 用 `declare module` 声明合并注入 4 种（bashExecution / custom / branchSummary / compactionSummary），共 7 种；Web UI 再注入带附件的消息。不继承（改不了核心包）、不用泛型（会污染所有签名）。
- **转换管道**：`transformContext`（同层塑形）→ `convertToLlm`（跨层翻译，必须）→ `streamSimple`。规则：3 种标准消息透传，自定义消息一律转成 `user`（LLM 要求 user/assistant 交替，系统注入信息放 user 最安全）。
- **可见性三级**：全可见 / LLM 不可见 / 仅持久化。`!!` 前缀命令产生 `excludeFromContext: true` 的消息——留在 `context.messages` 里给 UI 渲染和落库，只在翻译那一刻返回 `undefined` 被 filter 掉。

---

## 8. 事件驱动：两条管道（ch07）

原文金句：**「Agent 对 pi.on 等，对 subscribe 不等」**；「能改行为是『等 + 读返回值』的结果，不是单独赋予的能力」。

- 事件源：10 种 `AgentEvent`，四层嵌套（Agent / Turn / Message / ToolExecution），每层 `start → update×N → end`：2+2+3+3。另有产品级事件 `agent_settled`、`compaction_start/end`、`auto_retry_*`、`queue_update` 等。
- **管道 A `session.subscribe`**：`this._emit(event)` 同步调用、**丢弃返回值**，listener 返回 `void`，async 里的错误不会冒泡（自己 try-catch）。
- **管道 B `pi.on`**：`await this._emitExtensionEvent(event)`，等着读 handler 返回值。独占 5 个决策点：`input` / `before_agent_start` / `context` / `tool_call` / `tool_result`。
- 派发三路径：通知型（串行 await + try-catch 隔离 + 忽略返回值，充当同步屏障）、决策型 `emitToolCall`（读返回值、`block` 短路、**唯一没有 try-catch**——fail-closed：扩展崩了宁可不放行工具）、链式 transform（`context` / `tool_result` / `before_agent_start` / `input`，前一个 handler 的输出喂下一个）。
- 坑：`message_end` 一轮 prompt 会触发多次（含调工具的中间消息），要做收尾用 `agent_settled`；`agent_end` 带 `willRetry`，自动重试（默认 enabled，maxRetries=3）会多发。
- 判据一句话：**代码要不要改变 Agent 的行为？要改 → 必须 await + 读返回值；只观察 → fire-and-forget。**

---

## 9. 上下文工程：四层漏斗（ch08）

原文：**「没有任何单一机制能搞定所有上下文问题」「上下文工程不是单纯压缩，而是塑形」**。

1. **工具输出截断**（`truncate.ts`）：`DEFAULT_MAX_LINES=2000`、`DEFAULT_MAX_BYTES=50*1024`、`GREP_MAX_LINE_LENGTH=500`，行数与字节**谁先触发谁赢**（行数管可读性，字节防单行 minified 炸窗）。`read` 用 `truncateHead`（文件头 import/接口密度高），`bash` 用 `truncateTail`（错误堆栈在末尾）。UTF-8 从尾部逐字符累加、代理对不可切；`TruncationResult` 记 `truncatedBy/totalLines/totalBytes/lastLinePartial`，末尾附 `[Showing lines 6501-8500 of 8500. Full output: /tmp/pi-bash-xxx.log]` 当逃生通道（模型可以自己再 read）。
2. **系统提示词组装**：agentDir/CLAUDE.md → 祖先目录（/ 到 cwd 上一层）→ cwd，用 `<project_instructions path="...">` 包住。九段骨架：角色 → 工具列表 → guidelines → Pi 文档路径 → appendSystemPrompt → project_context → available_skills → 当前日期 → cwd。
3. **技能懒加载**：清单约 500 token，全文约 50K token（10 个 × 2000 字），按需 `read` 才进上下文。
4. **Compaction / 分支摘要**：见下章。

---

## 10. 上下文压缩（ch09）

- 为什么需要：每轮重发全史，50 轮 × 3000 token ≈ 150K，逼近 200K 就报 `prompt is too long`。删旧消息会失忆，摘要让「原始录像」变成「摘要笔记」：185K → 约 60K（10K 摘要 + 50K 近期）。
- **时序是钥匙**：不在对话中触发，而在两轮之间——`agent_end` 后检查 token，超阈值才压缩（找切点 → 生成摘要 → 写 `CompactionEntry` 进 Session Tree），下一轮由 `buildSessionContext()` 重建。
- 触发：`contextTokens > contextWindow - reserveTokens`（200,000 − 16,384 = **183,616**；`keepRecentTokens` 默认 **20,000**）。估算 `Math.ceil(chars / 4)`。
- 切点 `findCutPoint`：**从后往前**累积 token（逆向思考：不是「哪里能切」而是「哪里值得保留」），有效切点只允许 user / assistant，**toolResult 绝不作切点**（否则模型看到「调了工具却没有结果」）。若切在 assistant，`isSplitTurn` 用 `TURN_PREFIX_SUMMARIZATION_PROMPT` 给前半段补三段摘要（Original Request / Early Progress / Context for Suffix），`Promise.all` 并行生成。
- 六段摘要：Goal / Constraints & Preferences / Progress(Done, In Progress, Blocked) / Key Decisions / Next Steps / Critical Context；`maxTokens = min(0.8 × reserveTokens, model.maxTokens)`。多次压缩用 `UPDATE_SUMMARIZATION_PROMPT` 带 `previousSummary` 做增量（对抗摘要漂移）。`extractFileOperations` 维护 `<read-files>` / `<modified-files>`。
- 分支摘要：LCA 找分叉点，从 leaf 爬到 LCA 收集被弃分支，5 段（无 Critical Context），`maxTokens` 写死 **2048**。
- 已知精度问题：`chars/4` 对中文是**低估**（1 汉字约 1–2 token 却只算 0.25），纯中文会话容易「以为还没到阈值」。

---

## 11. 会话管理：树 + append-only（ch10）

- 把「存哪里」和「长什么样」拆成两个正交问题。结构选树（DAG），因为对话本来就不线性（重试/分支/回退），线性数组「删了就没了」。
- 三个操作：追加 = 建带 `parentId` 的 Entry → `byId.set` → 移动 `leafId`；**回退 `branch(id)` 的全部实现就是 `this.leafId = id`**（不删数据，只移动指针）；分支 = 回退 + 追加的自然结果。`branchWithSummary()` 给被弃分支留「遗言」（`BranchSummaryEntry`）。
- 重建线性上下文：从 `leafId` 沿 `parentId` 爬到 root 再 reverse；然后按类型分派——4 类进 messages（Message / CustomMessage / Compaction / BranchSummary），2 类只改状态（ModelChange / ThinkingLevelChange，覆盖式提取），3 类跳过（Label / SessionInfo / Custom）。**状态节点化**的好处：回退时模型和思考级别自动回到当时的值。
- 压缩非破坏性：遇到 `CompactionEntry` 按 `firstKeptEntryId` **选择性跳过**，回退到它之前旧消息照常出现。
- 存储：JSONL，首行 `{"type":"session","version":3,"id":"UUIDv7","cwd":...}`，每行一个 Entry，id 为 8 位短 UUID，日常 `appendFileSync`。只有「克隆分支副本 / 修复损坏文件」才全量重写。首次 assistant 未到之前不落盘，flush 时 `openSync("wx") + writeFileSync` 原子写，避免「有问无答」的半截对话。
- 坑：agent-core 与 coding-agent 两层实现不对齐——前者 11 种 Entry、异步 API、有 `SessionStorage` 接口；后者 9 种、同步、独立实现且**未实现该接口**。

---

## 12. 实战轨道：二次开发的落点（pr01–pr07）

### 12.1 创建链（pr02）

`createAgentSession()` 内部固定五步：`ModelRuntime` → `SettingsManager`（settings.json）→ `SessionManager`（默认落盘 `~/.pi/agent/sessions/--<encoded-cwd>--/`）→ `DefaultResourceLoader`（skills / extensions / AGENTS.md）→ 建 `Agent`。返回 `{ session, extensionsResult, modelFallbackMessage? }`。

`Session` 只有三个方法：`prompt()`（阻塞跑 ReAct）、`subscribe()`（注册回调，不阻塞）、`dispose()`。

四层抽象与「动哪一层」的导航：Runtime（模型/资源/持久化/配置，pr03、pr04）→ ExtensionRuntime（pr05 注册工具、pr06 挂钩子）→ Session（pr07 接浏览器）→ Tool。

### 12.2 系统提示词五段拼装（pr04）

```
① 基础人设（必须接管；回退链 systemPromptOverride > .pi/SYSTEM.md / ~/.pi/agent/SYSTEM.md > 硬编码）
+ ② 追加规则
+ ③ 项目上下文（AGENTS.md / CLAUDE.md）
+ ④ 技能描述（.pi/skills/*/SKILL.md；隐含前提：工具集里必须有 read，否则不拼）
+ ⑤ 工作目录（SDK 固定追加，无开关；只能用 before_agent_start 返回 { systemPrompt } 替换本轮）
```

### 12.3 自定义工具（pr05）

```ts
pi.registerTool(defineTool({
  name: "query_data", label: "查询数据",      // label 必填，缺了编译报错
  description: "……",                          // 给 LLM 看的
  parameters: Type.Object({ ... }),            // TypeBox：既转 JSON Schema 又做运行时校验
  execute: async (toolCallId, params, signal, onUpdate, ctx) => {
    signal.throwIfAborted();                   // 透传给 fetch / 数据库
    onUpdate?.({ content: [{ type: "text", text: "查询中…" }] }); // 变成 tool_execution_update
    return { content: [...], details: {...} }; // details 必填
  },
}));
```

- 校验失败时 `execute` **根本不会被调用**，错误自动回给 LLM 让它重试。
- 错误只有一种正确姿势：**抛异常**。`return { content, isError: true }` 里的 `isError` 会被静默忽略，LLM 收到的是「成功结果」。

### 12.4 决策钩子（pr06）

```ts
pi.on("tool_call", async (event) => {
  if (event.toolName !== "query_data") return;
  const limit = event.input?.limit;
  if (limit > MAX_LIMIT) return { block: true, reason: `单次最多返回 ${MAX_LIMIT} 行，你请求了 ${limit} 行。请加更精确的过滤条件后重试。` };
});

pi.on("context", async (event) => {
  // 每轮 LLM 调用都触发，别在这里查库
  return { messages: [{ role: "user", content: memoryText, timestamp: Date.now() }, ...event.messages] };
});
```

- 改 `event.input` 是静默收紧参数（LLM 不知道，且**框架改完不再做 Schema 校验**，合法性自负）；`return block` 才会让 LLM 看到原因。
- `context` 的 `event.messages` 是框架深拷贝，可以安全改。

### 12.5 上线（pr07）

四种接入：TUI、`pi -p`（打印）、RPC（`pi --mode rpc`，stdin 命令 / stdout 事件）、进程内 SDK（只有 Node，控制力最强）。**SDK 没有 HTTP/SSE，桥接要自己写**：

```ts
const off = session.subscribe((event) => { const p = translateEvent(event); if (p) res.write(p); });
req.on("close", () => { off(); session.abort(); });
try { await session.prompt(message); } finally { res.write(sse("done", {})); res.end(); }
```

---

## 13. 数字速查表

| 项 | 值 | 出处 |
|---|---|---|
| 版本 | Pi v0.80.2 / SDK 0.83.0 | ch01 / pr01 |
| Node 要求 | ≥ 22.19.0（`engines` 硬约束；缺 `"type":"module"` 直接报错） | pr01 |
| 系统提示词 + 工具 | < 1000 token（静态模板约 90 词） | ch01 |
| Provider | 35 个 KnownProvider / 约 27 品牌 / 10 种 API 翻译器 | ch01 / ch04 |
| 事件 | 12 种 AssistantMessageEvent；10 种 AgentEvent（2+2+3+3） | ch04 / ch07 |
| 事件总线 | 约 33 个事件，subscribe 收不到约 21 个；5 个决策点独占 | ch07 / pr06 |
| 截断 | 2000 行 / 50 KB / grep 单行 500 字符 | ch08 |
| 压缩 | 阈值 = contextWindow − 16384；keepRecent 20000；分支摘要 2048 | ch09 |
| 工具 | 4 核心 + 3 辅助；20K token 的 MCP 工具描述是被舍弃的理由之一 | ch01 / ch05 |
| 缓存 | 最多 4 个 breakpoint；命中价约为输入 1/10 | ch04 |
| 模型字段默认 | `name ?? id`、`contextWindow ?? 128000`、`maxTokens ?? 16384` | pr03 |

---

## 14. 如果我要自己实现一个 Agent，可以直接抄的清单

**架构**

1. 先画依赖箭头再写码：模型层（只管翻译）、循环层（只管 ReAct）、产品层（只管业务），**底层不许 import 上层**。
2. 类型递进：底层最小接口，上层 `extends` / 联合类型扩展，用包装器注入上层上下文，而不是把字段全塞进一个接口。

**循环**

3. 内核只认一件事：本轮输出有没有 toolCall（且未全部 terminate）。`error/aborted` 硬停止、不检查追加队列。
4. Turn = 一次模型调用 + 该调用的全部工具；Trace 包 Turn。这个粒度决定事件、UI、日志、成本统计的正确性。
5. 流式用「push 空壳 → 原地替换」，先给 UI 逐字渲染，最后整体替换。

**工具**

6. 五步管道：预处理 → Schema 校验 → 前置拦截 → 执行 → 后置处理；每步失败都收敛成 `isError` 消息，永不 throw 到循环。
7. 错误信息面向模型写：「哪里错、为什么、下一步怎么改」。工具内部主动包装已知错误，框架只兜底搬运。
8. 并行执行分三阶段：准备顺序、执行并行、结果按调用顺序排列。判断不了冲突就整批串行。
9. 工具不直接调系统 API（Operations 接口），换取可测试、可远程、可换执行环境。

**消息 / 事件**

10. 内部消息是超集，协议消息是子集；在最后一刻、单向、有损地翻译（`convertToLlm`）。提前拍扁会让 UI 和持久化永久丢结构。
11. 观测与干预分两条管道，判据是「要不要改变行为」：要改就 await + 读返回值（fail-closed），只观察就 fire-and-forget。
12. 需要收尾用「稳定」事件（`agent_settled`），不要用会重复的 `message_end`。

**上下文 / 持久化**

13. 上下文工程 = 截断（减法）+ 注入规范（加法）+ 结构化摘要（塑形）+ 技能按需读（拉取），承认每层能力边界再组合。
14. 压缩放在回合边界，`toolResult` 永不作为切点；固定模板 + 增量更新防摘要漂移；把文件清单这类领域知识挂在结构化 `details` 上。
15. 会话存 append-only 树：认父不认子、回退只移动 `leafId`、重建时沿父链反序收集；状态（模型/思考级别）节点化，回退自动还原。

**产品**

16. 提示词分层：静态人设走 loader override（会话级一次），动态状态走 `context` 事件（每轮），不要混。
17. 默认不信任：工具用白名单（`setActiveToolsByName`，无黑名单），传 `[]` 会让 function calling 全失效退化成聊天。
18. 配置默认值要显式（contextWindow 128K、maxTokens 16K），Key 优先级要写进文档（`setRuntimeApiKey` > auth.json > models.json > 环境变量——写死的字面 Key 会盖过环境变量）。

---

## 15. 我读下来最值得警惕的三个「反直觉」

1. **模型不会说「我完成了」**。停止条件是工程约定，不是模型能力。所有「让 Agent 自己判断任务完成」的产品设计，最后都在偷偷做「有没有 toolCall / 有没有 finish 标记」的规则判断。
2. **异常是最差的错误载体**。对 Agent 来说，错误的价值在于「模型看见并处理」，所以错误必须是消息、必须具体、必须落在对话历史里。
3. **能力越多，可观察性越差**。Pi 砍掉 MCP / 子 Agent / 计划模式，换来的是「你能看到模型看到的每一条消息」。这不是保守，是把「可调试性」当成一等公民。
