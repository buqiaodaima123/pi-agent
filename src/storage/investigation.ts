import type pg from "pg";
import type { ClaimedRun } from "../queue/claim.js";
import { LeaseLostError } from "../queue/claim.js";
import type { Evidence } from "../domain/evidence.js";
import { activeHypothesis, changeHypotheses, emptyInvestigation, type HypothesisChange, type InvestigationState, type Probe } from "../domain/investigation.js";
import { withTransaction } from "./db.js";

/** One writer per Pi attempt. Persist each change before exposing it to the loop. */
export class Investigation {
  private state: InvestigationState = emptyInvestigation;
  private revision = 0;

  constructor(private readonly pool: pg.Pool, private readonly run: ClaimedRun,
    private readonly allowedServices: readonly string[]) {}

  snapshot(): InvestigationState {
    return this.state;
  }

  async update(changes: readonly HypothesisChange[], evidence: readonly Evidence[]): Promise<void> {
    const currentEvidence = evidence.filter((item) => item.runId === this.run.runId && item.attemptId === this.run.attemptId);
    await this.save(changeHypotheses(this.state, changes, this.allowedServices, currentEvidence), { type: "hypotheses", changes });
  }

  async startProbe(callId: string, tool: string, hypothesisId: string, question: string): Promise<void> {
    activeHypothesis(this.state, hypothesisId);
    if (!question.trim()) throw new Error("取证需要验证问题");
    if (this.state.probes.some((probe) => probe.callId === callId)) throw new Error("工具调用编号已使用");
    const probe: Probe = { callId, tool, hypothesisId, question: question.trim(), status: "started", evidenceIds: [] };
    await this.save({ ...this.state, probes: [...this.state.probes, probe] }, { type: "probe_started", callId, hypothesisId });
  }

  async finishProbe(callId: string, status: Exclude<Probe["status"], "started">, evidence: readonly Evidence[], errorCode?: string): Promise<void> {
    const probe = this.state.probes.find((item) => item.callId === callId && item.status === "started");
    if (probe === undefined) return;
    const evidenceIds = evidence.filter((item) => item.runId === this.run.runId && item.attemptId === this.run.attemptId &&
      item.toolCallId === callId && item.tool === probe.tool).map((item) => item.id);
    const completed: Probe = { ...probe, status, evidenceIds, ...(errorCode === undefined ? {} : { errorCode }) };
    await this.save({ ...this.state, probes: this.state.probes.map((item) => item === probe ? completed : item) },
      { type: "probe_finished", callId, status, evidenceIds });
  }

  private async save(next: InvestigationState, change: unknown): Promise<void> {
    const revision = this.revision + 1;
    await withTransaction(this.pool, async (client) => {
      const owner = await client.query(
        `SELECT 1 FROM analysis_runs r JOIN run_attempts a ON a.run_id=r.id AND a.lease_token=r.lease_token
         WHERE r.id=$1 AND a.id=$2 AND r.lease_token=$3 AND r.lease_until>now()
           AND r.status='running' AND r.cancel_requested_at IS NULL FOR UPDATE OF r`,
        [this.run.runId, this.run.attemptId, this.run.leaseToken],
      );
      if (owner.rowCount !== 1) throw new LeaseLostError(this.run.runId);
      await client.query(
        "INSERT INTO investigation_snapshots (run_id, attempt_id, revision, change_json, state_json) VALUES ($1,$2,$3,$4,$5)",
        [this.run.runId, this.run.attemptId, revision, JSON.stringify(change), JSON.stringify(next)],
      );
    });
    this.state = next;
    this.revision = revision;
  }
}
