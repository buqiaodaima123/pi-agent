import { useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { Alert, Button, Card, ConfigProvider, Drawer, Empty, Input, Select, Spin, Tag } from "antd";
import "./styles.css";

type Incident = {
  id: string; service: string; source: string; symptom: string; severity: string;
  starts_at: string; external_status: string; run_id: string | null;
  run_status: string | null; alert_count: number; verdict: string | null;
};
type PageCursor = { before: string; beforeId: string };
type IncidentDetail = {
  runs: { id: string; sequence: number; status: string }[];
  alerts: { service: string; alert_name: string; starts_at: string; ends_at: string | null; status: string }[];
  notifications: { id: string; run_id: string; kind: string; status: string; attempts: number }[];
};
type Evidence = {
  id: string; kind: string; service: string; summary: string; collected_at: string;
  temporal_scope?: string; window_start?: string; window_end?: string; source_backend?: string;
  revision?: string; provider_tool_call_id?: string; facts?: unknown;
};
type RunDetail = {
  run: { status: string; usage_json: { budget?: { toolCalls: number; submissions: number; modelRequests: number }; tokens?: { input: number; output: number } } | null };
  diagnosis: {
    verdict: string; summary: string; rootCause: { service: string; explanation: string; evidenceIds: string[] } | null;
    findings: { statement: string; assessment: string; evidenceIds: string[] }[];
    hypotheses?: { explanation: string; supportEvidenceIds: string[]; refuteEvidenceIds: string[] }[];
    alternatives: { explanation: string; disposition: string; evidenceIds: string[] }[];
    missingEvidence: string[]; nextActions: { action: string; rationale: string; evidenceIds: string[] }[];
  } | null;
  evidence: Evidence[];
  investigation?: {
    hypotheses: { id: string; service: string; mechanism: string; claim: string; status: string; exclusion?: string;
      assessments: { evidenceId: string; relation: string; reason: string; resolution?: { evidenceId: string; reason: string } }[] }[];
    probes: { callId: string; hypothesisId: string; tool: string; question: string; status: string; evidenceIds: string[]; errorCode?: string }[];
  } | null;
  toolCalls: { name: string; status: string; duration_ms: number; error_code: string | null }[];
};
type RunEvent = { seq: string; type: string; created_at: string; payload: { toolName?: string } };
type Knowledge = {
  runbooks: Record<string, string[]>;
  history: { id: string; service: string; symptom: string; resolved_at: string; summary: string }[];
};
type Evaluation = {
  id: string; method: string; status: string; case_id: string; verdict: string | null; expected_verdict: string;
  observation_end: string; matched: boolean; tool_calls: number; cited_evidence: number; safety_rejections: number;
  duration_seconds: number | null; cost: number | null; model_config: { model?: string };
  expected_mechanism: string | null; mechanism: string | null;
  expected_service?: string | null; actual_service?: string | null;
};

const labels: Record<string, string> = {
  open: "告警中", resolved: "已恢复", firing: "告警中", queued: "排队中", running: "排查中", completed: "排查完成",
  failed: "失败", timed_out: "超时", cancelled: "已取消", diagnosed: "已定位", inconclusive: "证据不足",
  no_anomaly: "窗口内未发现异常", metric: "指标", log: "日志", trace: "链路", deployment: "部署",
  code: "源码", database: "数据库", pending: "待发送", sending: "发送中", sent: "已送达", skipped: "已跳过",
  accepted: "受理通知", final: "诊断通知", critical: "严重", warning: "警告", info: "提示",
  alertmanager: "Alertmanager", feishu: "飞书", api: "API", benchmark: "评测",
  ok: "成功", empty: "无样本", partial: "部分结果", error: "错误", started: "已开始",
};
const label = (key: string | null | undefined) => key ? labels[key] ?? key : "—";
const color = (key: string | null | undefined) => ["critical", "failed", "error"].includes(key ?? "") ? "red" :
  ["open", "firing", "warning", "inconclusive", "empty", "partial"].includes(key ?? "") ? "orange" :
  ["resolved", "completed", "sent", "ok", "diagnosed", "no_anomaly"].includes(key ?? "") ? "green" : "blue";
const timestamp = (iso: string | undefined | null) => iso ? new Date(iso).toLocaleString("zh-CN", { hour12: false }) : "—";

async function get<T>(path: string, token: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { headers: { Authorization: "Bearer " + token }, signal });
  if (!response.ok) throw new Error(response.status === 401 ? "访问令牌无效" : "请求失败（" + response.status + "）");
  return response.json() as Promise<T>;
}

async function watchRun(id: string, token: string, signal: AbortSignal, onEvent: (event: RunEvent) => void): Promise<void> {
  let cursor = "0";
  while (!signal.aborted) {
    const response = await fetch("/v1/runs/" + id + "/stream", {
      headers: { Authorization: "Bearer " + token, "Last-Event-ID": cursor }, signal,
    });
    if (!response.ok || !response.body) throw new Error("运行动态连接失败");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    try {
      while (!signal.aborted) {
        const part = await reader.read();
        if (part.done) break;
        pending += part.value;
        let end = pending.indexOf("\n\n");
        while (end >= 0) {
          const frame = pending.slice(0, end).split("\n");
          pending = pending.slice(end + 2);
          if (frame.includes("event: terminal")) return;
          const data = frame.find((line) => line.startsWith("data: "));
          if (data) {
            const event = JSON.parse(data.slice(6)) as RunEvent;
            cursor = event.seq;
            onEvent(event);
          }
          end = pending.indexOf("\n\n");
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

function App() {
  const [token, setToken] = useState("");
  const [draft, setDraft] = useState("");
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [status, setStatus] = useState("all");
  const [cursor, setCursor] = useState<PageCursor | null>(null);
  const [next, setNext] = useState<PageCursor | null>(null);
  const [generation, setGeneration] = useState(0);
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [run, setRun] = useState<RunDetail | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [busy, setBusy] = useState(false);
  const [fault, setFault] = useState("");
  const [streamFault, setStreamFault] = useState("");
  const [view, setView] = useState<"incidents" | "knowledge" | "eval">("incidents");
  const [knowledge, setKnowledge] = useState<Knowledge | null>(null);
  const [evaluations, setEvaluations] = useState<Evaluation[] | null>(null);
  const incident = incidents.find((item) => item.id === selected);

  useEffect(() => {
    if (!token) return;
    const stop = new AbortController();
    setBusy(true);
    setFault("");
    const params = new URLSearchParams({ ...(cursor ?? {}), ...(status === "all" ? {} : { status }) });
    void get<{ incidents: Incident[]; next: PageCursor | null }>("/v1/incidents?" + params, token, stop.signal)
      .then((page) => {
        setIncidents(page.incidents);
        setNext(page.next);
        setSelected((current) => page.incidents.some((item) => item.id === current) ? current : page.incidents[0]?.id ?? null);
      }).catch((error: Error) => { if (!stop.signal.aborted) setFault(error.message); })
      .finally(() => { if (!stop.signal.aborted) setBusy(false); });
    return () => stop.abort();
  }, [token, status, cursor, generation]);

  useEffect(() => {
    if (!selected || !token) return;
    const stop = new AbortController();
    const refresh = () => get<IncidentDetail>("/v1/incidents/" + selected, token, stop.signal)
      .then((data) => {
        setDetail(data);
        setRunId((current) => data.runs.some((item) => item.id === current) ? current : data.runs.at(-1)?.id ?? null);
      }).catch((error: Error) => { if (!stop.signal.aborted) setFault(error.message); });
    void refresh();
    const timer = setInterval(() => void refresh(), 8_000);
    return () => { stop.abort(); clearInterval(timer); };
  }, [selected, token, generation]);

  useEffect(() => {
    if (!runId || !token) return;
    const stop = new AbortController();
    setEvents([]);
    setStreamFault("");
    let requestNumber = 0;
    const refresh = async () => {
      const current = ++requestNumber;
      const status = await get<RunDetail>("/v1/runs/" + runId, token, stop.signal);
      if (!stop.signal.aborted && current === requestNumber) setRun(status);
    };
    void (async () => {
      try {
        await refresh();
        await watchRun(runId, token, stop.signal, (event) => {
          setEvents((old) => [...old.slice(-49), event]);
          if (event.type === "tool_execution_end") void refresh().catch(() => undefined);
        });
        if (!stop.signal.aborted) await refresh();
      } catch (error) {
        if (!stop.signal.aborted) setStreamFault((error as Error).message);
      }
    })();
    return () => stop.abort();
  }, [token, runId, generation]);

  useEffect(() => {
    if (!token || view === "incidents") return;
    const stop = new AbortController();
    const load = view === "knowledge" ? get<Knowledge>("/v1/knowledge", token, stop.signal).then(setKnowledge) :
      get<{ evaluations: Evaluation[] }>("/v1/evaluations", token, stop.signal).then((data) => setEvaluations(data.evaluations));
    void load.catch((error: Error) => { if (!stop.signal.aborted) setFault(error.message); });
    return () => stop.abort();
  }, [token, view, generation]);

  function selectIncident(id: string) {
    if (selected === id) return;
    setDetail(null); setRun(null); setRunId(null); setEvents([]); setSelected(id);
  }
  function connect(event: FormEvent) {
    event.preventDefault();
    setToken(draft.trim());
    setDraft("");
  }
  async function openEvidence(id: string) {
    try {
      setEvidence((await get<{ evidence: Evidence }>("/v1/evidence/" + id, token)).evidence);
    } catch (error) {
      setFault((error as Error).message);
    }
  }
  const references = (ids: string[]) => ids.length === 0 ? null : <div className="references">{ids.map((id) =>
    <Button key={id} size="small" onClick={() => void openEvidence(id)}>{label(run?.evidence.find((item) => item.id === id)?.kind)} · {id.slice(0, 8)}</Button>)}</div>;
  const diagnosis = run?.diagnosis;
  return <ConfigProvider theme={{ token: { colorPrimary: "#075e57", borderRadius: 8, fontFamily: "Inter, 'Microsoft Yahei', system-ui, sans-serif" } }}>
    <header className="top">
      <a href="/" className="brand" aria-label="PiOps 首页"><span className="logo">π</span>PiOps <span className="divider"/> 故障工作台</a>
      {token && <div className="controls"><Button onClick={() => setGeneration((n) => n + 1)}>刷新</Button>
        <Button type="text" onClick={() => {
          setToken(""); setFault(""); setIncidents([]); setSelected(null); setDetail(null); setRunId(null); setRun(null);
          setEvents([]); setEvidence(null); setCursor(null); setNext(null); setKnowledge(null); setEvaluations(null); setView("incidents");
        }}>断开</Button></div>}
    </header>
    <main>
      {!token ? <Card className="sign-in">
        <h1>连接排查工作台</h1>
        <form onSubmit={connect}>
          <label htmlFor="access">API 访问令牌</label>
          <Input.Password id="access" autoComplete="off" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <Button htmlType="submit" type="primary" disabled={!draft.trim()}>连接</Button>
        </form>
      </Card> : <>
        {fault && <Alert type="error" showIcon title={fault} closable onClose={() => setFault("")}/>}
        <nav className="navigation" aria-label="工作台">
          <Button type={view === "incidents" ? "primary" : "default"} onClick={() => setView("incidents")}>事件工作台</Button>
          <Button type={view === "knowledge" ? "primary" : "default"} onClick={() => setView("knowledge")}>排查知识</Button>
          <Button type={view === "eval" ? "primary" : "default"} onClick={() => setView("eval")}>评测</Button>
        </nav>
        {view === "knowledge" && <section className="inspection">
          <h1>排查知识</h1>
          {!knowledge ? <Spin /> : <>
            <div className="runbooks">{Object.entries(knowledge.runbooks).map(([topic, steps]) =>
              <Card title={({ errors: "请求错误", latency: "请求延迟", database: "数据库" } as Record<string, string>)[topic]} key={topic}>
                <ol>{steps.map((step) => <li key={step}>{step}</li>)}</ol></Card>)}</div>
            <Card title="历史事件">
              {knowledge.history.length === 0 ? <Empty description="暂无已恢复且完成诊断的事件" /> : <ul className="plain">{knowledge.history.map((item) =>
                <li className="action" key={item.id}><b>{item.service} · {item.symptom}</b><p>{item.summary}</p><small>{timestamp(item.resolved_at)}</small></li>)}</ul>}
            </Card>
          </>}
        </section>}
        {view === "eval" && <section className="inspection">
          <h1>评测</h1>
          {!evaluations ? <Spin /> : <Card title="对照结果" className="eval">
            {evaluations.length === 0 ? <Empty description="暂无运行结果" /> : <div className="table-scroll"><table>
              <thead><tr><th>案例</th><th>方法</th><th>结论</th><th>命中</th><th>取证 / 引用</th><th>安全拦截</th><th>耗时</th><th>模型成本</th></tr></thead>
              <tbody>{evaluations.map((item) => <tr key={item.id}><td>{item.case_id}<small>{timestamp(item.observation_end)}</small></td>
                <td>{({ agent: "完整 Pi Agent", "agent-plain": "基础 Pi Agent", sop: "固定 SOP", direct: "模型直答" } as Record<string, string>)[item.method] ?? item.method}
                  <small>{item.model_config.model}</small></td>
                <td>{item.method === "direct" && item.verdict ? "预测 · " : ""}{label(item.verdict ?? item.status)}
                  {item.actual_service && <small>{item.actual_service}{item.mechanism ? " · " + item.mechanism : ""}</small>}
                  <small>预期 {label(item.expected_verdict)}{item.expected_service ? " · " + item.expected_service : ""}{item.expected_mechanism ? " · " + item.expected_mechanism : ""}</small></td>
                <td>{item.expected_verdict === "diagnosed" && !item.expected_service ? <Tag>旧口径</Tag> :
                  <Tag color={item.matched ? "green" : "orange"}>{item.matched ? "命中" : "未命中"}</Tag>}</td>
                <td>{item.tool_calls} / {item.cited_evidence}</td><td>{item.safety_rejections}</td>
                <td>{item.duration_seconds === null ? "—" : item.duration_seconds + " s"}</td>
                <td>{item.cost === null ? "—" : "$" + item.cost.toFixed(4)}</td></tr>)}</tbody>
            </table></div>}
          </Card>}
        </section>}
        {view === "incidents" && <div className="workspace">
          <section className="inbox" aria-label="事件列表">
            <div className="section-title"><h1>事件</h1><Select aria-label="告警状态筛选" value={status}
              onChange={(value) => { setCursor(null); setStatus(value); }}
              options={[{ value: "all", label: "全部状态" }, { value: "open", label: "告警中" }, { value: "resolved", label: "已恢复" }]} /></div>
            {busy && <Spin size="small" />}
            {!busy && incidents.length === 0 && <Empty description="当前没有事件" />}
            {incidents.map((item) => <button className={"incident " + (item.id === selected ? "selected" : "")}
              aria-pressed={item.id === selected} key={item.id} onClick={() => selectIncident(item.id)}>
              <span className="incident-meta"><span>{item.service}</span><Tag color={color(item.severity)}>{label(item.severity)}</Tag></span>
              <strong>{item.symptom}</strong>
              <span className="incident-footer">{label(item.external_status)} · {item.alert_count > 0 ? item.alert_count + " 条告警" : label(item.source)} <small>{timestamp(item.starts_at)}</small></span>
            </button>)}
            <div className="controls pagination">{cursor && <Button onClick={() => setCursor(null)}>回到首页</Button>}
              {next && <Button onClick={() => setCursor(next)}>下一页</Button>}</div>
          </section>
          <section className="inspection" aria-label="排查详情">
            {!incident ? <Card><Empty description="选择一个事件查看排查进度" /></Card> : <>
              <div className="case-header">
                <div className="incident-meta"><span>{incident.service}</span><span>{timestamp(incident.starts_at)}</span></div>
                <h2>{incident.symptom}</h2>
                <div><Tag color={color(incident.external_status)}>{label(incident.external_status)}</Tag>
                  {run && <Tag color={color(run.run.status)}>{label(run.run.status)}</Tag>}
                  {diagnosis && <Tag color={color(diagnosis.verdict)}>{label(diagnosis.verdict)}</Tag>}</div>
              </div>
              {detail && detail.alerts.length > 0 && <Card title="关联告警"><ul className="plain">{detail.alerts.map((alert, index) =>
                <li key={index}><span><b>{alert.service}</b> · {alert.alert_name || "告警"} <small>{timestamp(alert.starts_at)}</small></span>
                  <Tag color={color(alert.status)}>{label(alert.status)}</Tag></li>)}</ul></Card>}
              {detail && detail.runs.length > 0 && <div className="section-title"><h3>排查记录</h3>
                <Select aria-label="选择排查记录" value={runId} onChange={(value) => { setRun(null); setRunId(value); }}
                  options={detail.runs.map((item) => ({ value: item.id, label: "第 " + item.sequence + " 次 · " + label(item.status) }))}/></div>}
              {detail && detail.runs.length === 0 && <Card><Empty description="该事件没有排查任务" /></Card>}
              {runId && !run && !streamFault && <Spin />}
              {streamFault && <Alert type="warning" showIcon title={streamFault} />}
              {run && <>
                <Card title="诊断结论">
                  {diagnosis ? <div className="diagnosis"><p>{diagnosis.summary}</p>
                    {diagnosis.rootCause && <div className="finding"><b>根因 · {diagnosis.rootCause.service}</b><p>{diagnosis.rootCause.explanation}</p>{references(diagnosis.rootCause.evidenceIds)}</div>}
                    {diagnosis.findings.map((finding, i) => <div className="finding" key={i}><Tag>{finding.assessment === "observed" ? "观测" : "推断"}</Tag>{finding.statement}{references(finding.evidenceIds)}</div>)}
                    {!run.investigation && diagnosis.hypotheses?.map((item, i) => <div className="finding" key={i}><b>假设 · {item.explanation}</b>
                      {item.supportEvidenceIds.length > 0 && <div>支持证据{references(item.supportEvidenceIds)}</div>}
                      {item.refuteEvidenceIds.length > 0 && <div>反证{references(item.refuteEvidenceIds)}</div>}</div>)}
                    {diagnosis.alternatives.map((item, i) => <div className="finding" key={i}><Tag>{item.disposition === "contradicted" ? "已排除" : "候选"}</Tag>{item.explanation}{references(item.evidenceIds)}</div>)}
                    {diagnosis.missingEvidence.length > 0 && <><h4>证据缺口</h4><ul>{diagnosis.missingEvidence.map((item, i) => <li key={i}>{item}</li>)}</ul></>}
                  </div> : <Empty description={["running", "queued"].includes(run.run.status) ? "排查进行中" : "没有已保存的诊断结论"} />}
                </Card>
                {run.investigation && run.investigation.hypotheses.length > 0 && <Card title="假设与取证">
                  {run.investigation.hypotheses.map((item) => <div className="finding" key={item.id}>
                    <Tag color={item.status === "challenged" ? "orange" : item.status === "supported" ? "green" : "default"}>
                      {({ open: "待验证", supported: "有支持证据", challenged: "有反证待处理", excluded: "已排除" } as Record<string, string>)[item.status] ?? item.status}
                    </Tag><b>{item.id} · {item.service} · {item.claim}</b>
                    {item.exclusion && <p>{item.exclusion}</p>}
                    {item.assessments.map((assessment) => <div key={assessment.evidenceId}>
                      <p>{({ supports: "支持", refutes: "反证", context: "背景" } as Record<string, string>)[assessment.relation]} · {assessment.reason}</p>
                      {references([assessment.evidenceId])}
                      {assessment.resolution && <><p>已处理 · {assessment.resolution.reason}</p>{references([assessment.resolution.evidenceId])}</>}
                    </div>)}
                    <details><summary>验证记录</summary>
                      <ul className="plain">{run.investigation!.probes.filter((probe) => probe.hypothesisId === item.id).map((probe) =>
                        <li className="action" key={probe.callId}><b>{probe.question}</b>
                          <p>{probe.tool} · {label(probe.status)}{probe.errorCode ? " · " + probe.errorCode : ""}</p>
                          {references(probe.evidenceIds)}</li>)}</ul>
                    </details>
                  </div>)}
                </Card>}
                {diagnosis && diagnosis.nextActions.length > 0 && <Card title="处置建议"><ul className="plain">
                  {diagnosis.nextActions.map((action, index) => <li className="action" key={index}><b>{action.action}</b><p>{action.rationale}</p>{references(action.evidenceIds)}</li>)}
                </ul></Card>}
                <Card title="证据">{run.evidence.length === 0 ? <Empty description="暂无证据" /> : <ul className="plain">
                  {run.evidence.map((item) => <li key={item.id}><Button type="link" className="evidence-link" onClick={() => void openEvidence(item.id)}><Tag>{label(item.kind)}</Tag>{item.summary}</Button></li>)}
                </ul>}</Card>
                <Card title="运行记录">
                  {run.run.usage_json?.budget && <p>取证 {run.run.usage_json.budget.toolCalls} 次 · 模型请求 {run.run.usage_json.budget.modelRequests} 次 · 提交 {run.run.usage_json.budget.submissions} 次</p>}
                  <ul className="plain">{run.toolCalls.map((tool, i) => <li key={i}><span>{tool.name} {tool.error_code && <small>{tool.error_code}</small>}</span><Tag color={color(tool.status)}>{label(tool.status)}</Tag></li>)}</ul>
                  {events.length > 0 && <details><summary>实时事件（{events.length}）</summary><ul className="plain">
                    {events.map((event) => <li key={event.seq}>{event.type} {event.payload.toolName}<small>{timestamp(event.created_at)}</small></li>)}
                  </ul></details>}
                </Card>
                {detail && detail.notifications.some((notice) => notice.run_id === runId) && <Card title="飞书通知"><ul className="plain">
                  {detail.notifications.filter((notice) => notice.run_id === runId).map((notice) => <li key={notice.id}>
                    <span>{label(notice.kind)} · 尝试 {notice.attempts} 次</span><Tag color={color(notice.status)}>{label(notice.status)}</Tag></li>)}
                </ul></Card>}
              </>}
            </>}
          </section>
        </div>}
      </>}
    </main>
    <Drawer title="证据详情" open={evidence !== null} onClose={() => setEvidence(null)} size="large">
      {evidence && <><Tag>{label(evidence.kind)}</Tag><Tag>{evidence.service}</Tag><p>{evidence.summary}</p>
        <dl><dt>数据源</dt><dd>{evidence.source_backend ?? "—"}</dd><dt>观察窗口</dt><dd>{timestamp(evidence.window_start)} 至 {timestamp(evidence.window_end)}</dd>
          <dt>工具调用编号</dt><dd>{evidence.provider_tool_call_id ?? "—"}</dd>{evidence.revision && <><dt>版本</dt><dd>{evidence.revision}</dd></>}</dl>
        <pre>{JSON.stringify(evidence.facts, null, 2)}</pre></>}
    </Drawer>
  </ConfigProvider>;
}

createRoot(document.getElementById("root")!).render(<App />);
