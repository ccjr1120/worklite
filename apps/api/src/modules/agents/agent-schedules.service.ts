import { agents, agentExecutions, auditLogs, chatConversationSessions, scheduledAgentTasks, workspaces, type Database } from '@worklite/db';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq, lte } from 'drizzle-orm';
import type { Request } from 'express';

import { DATABASE } from '../../infrastructure/database.module';
import { runtimeAdmissionClosed } from '../../infrastructure/runtime-upgrade-state';
import { AgentExecutionsService } from './agent-executions.service';
import { nextScheduledRun } from './schedule-rule';
import { StatusPanelsService } from '../status-panels/status-panels.service';

@Injectable()
export class AgentSchedulesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentSchedulesService.name);
  private timer?: NodeJS.Timeout;
  private ticking = false;
  constructor(@Inject(DATABASE) private readonly db: Database, private readonly executions: AgentExecutionsService, private readonly statusPanels: StatusPanelsService) {}
  onModuleInit(): void {
    if (process.env.WORKLITE_PREFLIGHT === '1') return;
    this.timer = setInterval(() => void this.tick(), 10_000); this.timer.unref();
    void this.tick();
  }
  onModuleDestroy(): void { if (this.timer) clearInterval(this.timer); }
  async tick(): Promise<void> {
    if (this.ticking || runtimeAdmissionClosed()) return;
    this.ticking = true;
    // Status Tasks are deterministic refreshes (no Agent run); they only start background work here.
    void this.statusPanels.tick().catch((error) => this.logger.warn(`Status panel check failed: ${error instanceof Error ? error.message : String(error)}`));
    try {
      const running = this.db.select().from(scheduledAgentTasks).where(eq(scheduledAgentTasks.running, true)).all();
      for (const task of running) {
        const execution = task.activeExecutionId ? this.db.select({ status: agentExecutions.status }).from(agentExecutions).where(eq(agentExecutions.id, task.activeExecutionId)).get() : undefined;
        if (execution && ['running', 'waiting_for_input'].includes(execution.status)) continue;
        this.db.update(scheduledAgentTasks).set({ running: false, activeExecutionId: null, lastStatus: execution?.status ?? 'failed', nextRunAt: nextScheduledRun(task, new Date()), updatedAt: new Date() }).where(and(eq(scheduledAgentTasks.id, task.id), eq(scheduledAgentTasks.running, true), task.activeExecutionId ? eq(scheduledAgentTasks.activeExecutionId, task.activeExecutionId) : undefined)).run();
      }
      const due = this.db.select({ task: scheduledAgentTasks, slug: workspaces.slug, conversationId: chatConversationSessions.id,
        agentName: agents.name, runtime: agents.runtime, collaboration: agents.collaboration }).from(scheduledAgentTasks)
        .innerJoin(workspaces, eq(workspaces.id, scheduledAgentTasks.workspaceId))
        .innerJoin(agents, and(eq(agents.id, scheduledAgentTasks.agentId), eq(agents.workspaceId, scheduledAgentTasks.workspaceId)))
        .innerJoin(chatConversationSessions, and(eq(chatConversationSessions.id, scheduledAgentTasks.conversationId), eq(chatConversationSessions.workspaceId, scheduledAgentTasks.workspaceId)))
        .where(and(eq(chatConversationSessions.state, 'active'), eq(scheduledAgentTasks.enabled, true), eq(scheduledAgentTasks.running, false), lte(scheduledAgentTasks.nextRunAt, new Date()))).all();
      for (const { task, slug, conversationId, agentName, runtime, collaboration } of due) {
        if (runtimeAdmissionClosed()) break;
        const claim = and(eq(scheduledAgentTasks.id, task.id), eq(scheduledAgentTasks.enabled, true),
          eq(scheduledAgentTasks.running, false), eq(scheduledAgentTasks.nextRunAt, task.nextRunAt));
        try {
          // Commit the claim and its Chat binding with the execution. Competing ticks cannot start a second run.
          await this.executions.create({} as Request, slug, task.agentId, { message: task.prompt, projectDirectory: task.projectDirectory ?? undefined }, (tx, executionId) => {
            const started = tx.update(scheduledAgentTasks).set({ running: true, lastRunAt: new Date(), updatedAt: new Date(),
              activeExecutionId: executionId, lastStatus: 'running' }).where(claim).run();
            if (!started.changes) throw new ScheduleClaimLost();
            tx.update(agentExecutions).set({ conversationId }).where(eq(agentExecutions.id, executionId)).run();
            const invocationId = runtime.kind === 'native' && collaboration ? `air_${randomUUID()}` : executionId;
            tx.insert(auditLogs).values({ id: `audit_${randomUUID()}`, workspaceId: task.workspaceId, action: 'chat_agent.dispatched', resource: executionId,
              metadata: { conversationId, scheduleId: task.id, agentId: task.agentId, agentName, invocationId, onCompletion: task.onCompletion } }).run();
          });
        } catch (error) {
          if (error instanceof ScheduleClaimLost) continue;
          this.db.update(scheduledAgentTasks).set({ lastStatus: 'failed', nextRunAt: nextScheduledRun(task, new Date()), updatedAt: new Date() }).where(claim).run();
          this.logger.warn(`Scheduled Agent task ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) { this.logger.warn(error instanceof Error ? error.message : 'Agent schedule check failed.'); }
    finally { this.ticking = false; }
  }
}

class ScheduleClaimLost extends Error {}
