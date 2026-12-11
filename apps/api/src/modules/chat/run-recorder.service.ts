import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { AgentRun, AgentRunDetail, AgentRunStep, AgentRunStepKind, GroupAgentId } from '@worklite/contracts';
import { agentRuns, agentRunSteps, type Database } from '@worklite/db';
import { DATABASE } from '../../infrastructure/database.module';
import { summarize, type FinalRunStatus, type RunRecorder } from '../../infrastructure/run-recorder';
import { ConversationsService } from './conversations.service';

const runView = (row: typeof agentRuns.$inferSelect): AgentRun => ({
  id: row.id, conversationId: row.conversationId, agent: row.agent, triggerMessageId: row.triggerMessageId, status: row.status,
  startedAt: row.startedAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null, error: row.error,
});

const stepView = (row: typeof agentRunSteps.$inferSelect): AgentRunStep => ({
  id: row.id, runId: row.runId, sequence: row.sequence, parentStepId: row.parentStepId, kind: row.kind, name: row.name, status: row.status,
  totalTokens: row.totalTokens, input: row.input, output: row.output, at: row.at.toISOString(),
});

/** Stores runs and steps, and announces each change on the conversation stream. */
@Injectable()
export class DbRunRecorder implements RunRecorder {
  constructor(@Inject(DATABASE) private readonly db: Database, private readonly conversations: ConversationsService) {}

  startRun(run: { id: string; conversationId: string; agent: GroupAgentId; triggerMessageId: string }): AgentRun {
    const view = runView(this.db.insert(agentRuns).values({ ...run, status: 'running' }).returning().get());
    this.conversations.publish(view.conversationId, { type: 'run', run: view });
    return view;
  }

  finishRun(runId: string, status: FinalRunStatus, error?: string): AgentRun {
    const stepStatus = status === 'completed' ? 'interrupted' : status;
    const { row, closed } = this.db.transaction((tx) => ({
      closed: tx.update(agentRunSteps).set({ status: stepStatus }).where(and(eq(agentRunSteps.runId, runId), eq(agentRunSteps.status, 'running'))).returning().all(),
      row: tx.update(agentRuns).set({ status, finishedAt: new Date(), error: error ? summarize(error) : null }).where(eq(agentRuns.id, runId)).returning().get(),
    }));
    if (!row) throw new NotFoundException(`运行 ${runId} 不存在。`);
    for (const step of closed) this.conversations.publish(row.conversationId, { type: 'run-step', runId, step: stepView(step) });
    const view = runView(row);
    this.conversations.publish(view.conversationId, { type: 'run', run: view });
    return view;
  }

  interruptRunning(): AgentRun[] {
    const ids = this.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.status, 'running')).all();
    return ids.map(({ id }) => this.finishRun(id, 'interrupted'));
  }

  startStep(runId: string, step: { parentStepId?: string; kind: AgentRunStepKind; name: string; input?: unknown }): AgentRunStep {
    return this.insertStep(runId, { ...step, status: 'running' });
  }

  recordStep(runId: string, step: { parentStepId?: string; kind: AgentRunStepKind; name: string; status: FinalRunStatus; input?: unknown; output?: unknown }): AgentRunStep {
    return this.insertStep(runId, step);
  }

  finishStep(stepId: string, result: { status: FinalRunStatus; output?: unknown }): AgentRunStep {
    const row = this.db.update(agentRunSteps).set({ status: result.status, output: summarize(result.output) }).where(eq(agentRunSteps.id, stepId)).returning().get();
    if (!row) throw new NotFoundException(`步骤 ${stepId} 不存在。`);
    return this.publishStep(row);
  }

  setTotalTokens(stepId: string, totalTokens: number): void {
    const row = this.db.update(agentRunSteps).set({ totalTokens }).where(eq(agentRunSteps.id, stepId)).returning().get();
    this.publishStep(row);
  }

  listRuns(conversationId: string): AgentRun[] {
    this.conversations.get(conversationId);
    return this.db.select().from(agentRuns).where(eq(agentRuns.conversationId, conversationId))
      .orderBy(desc(agentRuns.startedAt), sql`agent_runs.rowid desc`).all().map(runView);
  }

  getRun(conversationId: string, runId: string): AgentRunDetail {
    this.conversations.get(conversationId);
    const run = this.db.select().from(agentRuns).where(and(eq(agentRuns.conversationId, conversationId), eq(agentRuns.id, runId))).get();
    if (!run) throw new NotFoundException(`运行 ${runId} 不存在。`);
    const steps = this.db.select().from(agentRunSteps).where(eq(agentRunSteps.runId, runId)).orderBy(asc(agentRunSteps.sequence)).all();
    return { run: runView(run), steps: steps.map(stepView) };
  }

  private insertStep(runId: string, step: { parentStepId?: string; kind: AgentRunStepKind; name: string; status: 'running' | FinalRunStatus; input?: unknown; output?: unknown }): AgentRunStep {
    const row = this.db.transaction((tx) => {
      const { next } = tx.select({ next: sql<number>`coalesce(max(${agentRunSteps.sequence}), 0) + 1` })
        .from(agentRunSteps).where(eq(agentRunSteps.runId, runId)).get()!;
      return tx.insert(agentRunSteps).values({
        id: `step_${randomUUID().replaceAll('-', '').slice(0, 20)}`, runId, sequence: next, parentStepId: step.parentStepId ?? null,
        kind: step.kind, name: step.name, status: step.status, input: summarize(step.input), output: summarize(step.output),
      }).returning().get();
    });
    return this.publishStep(row);
  }

  private publishStep(row: typeof agentRunSteps.$inferSelect): AgentRunStep {
    const step = stepView(row);
    const run = this.db.select({ conversationId: agentRuns.conversationId }).from(agentRuns).where(eq(agentRuns.id, row.runId)).get();
    if (run) this.conversations.publish(run.conversationId, { type: 'run-step', runId: row.runId, step });
    return step;
  }
}
