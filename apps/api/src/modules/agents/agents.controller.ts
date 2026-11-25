import { AgentHistoryService } from './agent-history.service';
import { BadRequestException, Body, Controller, Delete, Get, Header, Headers, Logger, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { once } from 'node:events';
import type { Request, Response } from 'express';
import type { AgentExecutionEvent, CreateAgentRequest, AnswerAgentQuestionRequest, ContinueAgentExecutionRequest, CreateAgentExecutionRequest, RewindAgentExecutionRequest, UpdateAgentRequest } from '@worklite/contracts';
import { AgentExecutionsService } from './agent-executions.service';
import { AgentsService } from './agents.service';

const EVENT_PAGE_SIZE = 64;
const MAX_PENDING_EVENTS = 128;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;

@Controller('agents')
export class AgentsController {
  private readonly logger = new Logger(AgentsController.name);
  constructor(private readonly agents: AgentsService, private readonly executions: AgentExecutionsService, private readonly history: AgentHistoryService) {}


  @Get()
  list(@Req() request: Request) { return this.agents.list(request, 'personal'); }

  @Post()
  create(@Req() request: Request, @Body() body: CreateAgentRequest) { return this.agents.create(request, 'personal', body); }

  @Get('run-usage/:runId')
  runUsage(@Req() request: Request, @Param('runId') runId: string) {
    return this.history.usage(request, runId);
  }

  @Post(':agentId/executions/:executionId/steer')
  steer(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Body() body: ContinueAgentExecutionRequest) {
    return this.executions.steerRuntimeSession(request, 'personal', agentId, executionId, body);
  }

  @Delete(':agentId/executions/:executionId/queued-messages/:messageId')
  removeQueuedMessage(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Param('messageId') messageId: string) {
    return this.executions.removeQueuedMessage(request, 'personal', agentId, executionId, messageId);
  }

  @Delete(':agentId/executions/:executionId/session')
  closeSession(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string) {
    return this.executions.closeRuntimeSession(request, 'personal', agentId, executionId);
  }

  @Get(':agentId/history')
  listHistory(@Req() request: Request, @Param('agentId') agentId: string, @Query('offset') offset?: string) {
    const parsed = Number(offset ?? 0);
    return this.history.list(request, agentId, Number.isSafeInteger(parsed) && parsed >= 0 ? Math.min(parsed, 10000) : 0);
  }

  @Get(':agentId/history/:runId')
  getHistory(@Req() request: Request, @Param('agentId') agentId: string, @Param('runId') runId: string) {
    return this.history.detail(request, agentId, runId);
  }

  @Get(':agentId/sub-agents')
  children(@Req() request: Request, @Param('agentId') agentId: string) { return this.agents.children(request, 'personal', agentId); }

  @Post(':agentId/sub-agents')
  createChild(@Req() request: Request, @Param('agentId') agentId: string, @Body() body: CreateAgentRequest) { return this.agents.create(request, 'personal', { ...body, parentAgentId: agentId }); }

  @Get(':agentId/sub-agents/:childId')
  child(@Req() request: Request, @Param('agentId') agentId: string, @Param('childId') childId: string) { return this.agents.get(request, 'personal', childId, agentId); }

  @Patch(':agentId/sub-agents/:childId')
  updateChild(@Req() request: Request, @Param('agentId') agentId: string, @Param('childId') childId: string, @Body() body: UpdateAgentRequest) { return this.agents.update(request, 'personal', childId, { ...body, parentAgentId: agentId }); }

  @Delete(':agentId/sub-agents/:childId')
  deleteChild(@Req() request: Request, @Param('agentId') agentId: string, @Param('childId') childId: string) { return this.agents.delete(request, 'personal', childId, agentId); }

  @Get(':agentId')
  get(@Req() request: Request, @Param('agentId') agentId: string) {
    return this.agents.get(request, 'personal', agentId);
  }




  @Post(':agentId/executions')
  createExecution(@Req() request: Request, @Param('agentId') agentId: string, @Body() body: CreateAgentExecutionRequest) {
    return this.executions.create(request, 'personal', agentId, body);
  }

  @Get(':agentId/executions/:executionId')
  getExecution(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string) {
    return this.executions.get(request, 'personal', agentId, executionId);
  }

  @Get(':agentId/executions/:executionId/events')
  @Header('Cache-Control', 'no-cache, no-transform')
  async executionEvents(
    @Req() request: Request,
    @Param('agentId') agentId: string,
    @Param('executionId') executionId: string,
    @Headers('last-event-id') lastEventId: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    // Explicit reconnects create a new EventSource, whose Last-Event-ID is otherwise lost.
    const cursor = request.query?.afterSequence;
    const afterSequence = Math.max(parseLastEventId(lastEventId), parseLastEventId(typeof cursor === 'string' ? cursor : undefined));
    const execution = await this.executions.get(request, 'personal', agentId, executionId);
    if (response.destroyed) return;
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();
    let lastSequence = afterSequence;
    let replaying = true;
    let closed = false;
    let draining = false;
    let ending = false;
    let hasSnapshot = false;
    let pendingBytes = 0;
    const pending: Array<{ sequence: number; frame: string; bytes: number }> = [];
    const connection = new AbortController();
    const cleanup = () => {
      if (closed) return;
      closed = true;
      connection.abort();
      pending.length = 0;
      clearInterval(heartbeat);
      unsubscribe();
      response.off('close', cleanup);
      response.off('error', cleanup);
      response.off('drain', onDrain);
    };
    const disconnect = (error: unknown) => {
      if (closed) return;
      this.logger.warn(`Execution stream ${executionId} disconnected at sequence ${lastSequence}: ${String(error)}`);
      cleanup();
      response.destroy(error instanceof Error ? error : undefined);
    };
    const write = (frame: string) => {
      try { draining = response.write(frame) === false; }
      catch (error) { disconnect(error); }
    };
    const send = (sequence: number, frame: string) => {
      if (closed || (sequence > 0 && sequence <= lastSequence)) return;
      write(frame);
      if (!closed && sequence > 0) lastSequence = sequence;
    };
    const serialize = (event: AgentExecutionEvent) => `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`;
    const flushPending = () => {
      while (!closed && !draining && pending.length) {
        const { sequence, frame, bytes } = pending.shift()!;
        pendingBytes -= bytes;
        send(sequence, frame);
      }
      if (ending && !closed && !draining) {
        cleanup();
        response.end();
      }
    };
    const onDrain = () => {
      draining = false;
      if (!replaying) flushPending();
    };
    const queueLive = (event: AgentExecutionEvent) => {
      if (closed || event.executionId !== executionId || (event.sequence > 0 && event.sequence <= lastSequence)) return;
      if (event.data.kind === 'snapshot') hasSnapshot = true;
      const frame = serialize(event);
      if (!replaying && !draining) { send(event.sequence, frame); return; }
      const bytes = Buffer.byteLength(frame);
      if (pending.length >= MAX_PENDING_EVENTS || pendingBytes + bytes > MAX_PENDING_BYTES) {
        disconnect(new Error('The subscriber is too slow to keep up with execution events.'));
        return;
      }
      pending.push({ sequence: event.sequence, frame, bytes });
      pendingBytes += bytes;
    };
    const unsubscribe = this.executions.subscribe(queueLive);
    const heartbeat = setInterval(() => { if (!closed && !draining) write('event: ping\ndata: {}\n\n'); }, 15_000);
    response.once('close', cleanup);
    response.once('error', cleanup);
    response.on('drain', onDrain);
    try {
      for (;;) {
        const events = await this.executions.events(request, 'personal', agentId, executionId, lastSequence, EVENT_PAGE_SIZE);
        for (const event of events) {
          if (closed) return;
          if (draining) await once(response, 'drain', { signal: connection.signal });
          if (event.data.kind === 'snapshot') hasSnapshot = true;
          send(event.sequence, serialize(event));
        }
        if (closed) return;
        if (events.length < EVENT_PAGE_SIZE) break;
      }
      pending.sort((left, right) => left.sequence - right.sequence);
      replaying = false;
      flushPending();
      if (!hasSnapshot && afterSequence === 0) {
        queueLive({ sequence: 0, executionId, data: { kind: 'snapshot', execution }, createdAt: new Date().toISOString() });
      }
      if (closed) return;
      const latest = await this.executions.get(request, 'personal', agentId, executionId);
      // Background project tasks outlive the turn; keep delivering their progress and the
      // automatic report turn, matching the browser's observation rule.
      const activeProjectTasks = latest.toolCalls.some((call) => call.projectTask && (call.projectTask.status === 'running' || call.projectTask.status === 'waiting_for_input'));
      if (request.query?.follow !== '1' && (latest.status === 'completed' || latest.status === 'failed' || latest.status === 'cancelled') && !activeProjectTasks && latest.conversationStatus !== 'running' && latest.conversationStatus !== 'waiting_for_input') {
        ending = true;
        flushPending();
      }
    } catch (error) {
      disconnect(error);
    }
  }

  @Get(':agentId/executions/:executionId/history-archives/:resultRef')
  historyArchive(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Param('resultRef') resultRef: string, @Query('offset') offset?: string, @Query('maxChars') maxChars?: string) {
    return this.executions.readHistoryArchive(request, 'personal', agentId, executionId, resultRef, offset === undefined ? 0 : Number(offset), maxChars === undefined ? 12000 : Number(maxChars));
  }

  @Post(':agentId/executions/:executionId/messages')
  continueExecution(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Body() body: ContinueAgentExecutionRequest) {
    return this.executions.continue(request, 'personal', agentId, executionId, body);
  }

  @Post(':agentId/executions/:executionId/rewind')
  rewindExecution(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Body() body: RewindAgentExecutionRequest) {
    if (typeof body?.messageId !== 'string' || !body.messageId.trim()) throw new BadRequestException('messageId is required.');
    return this.executions.rewind(request, 'personal', agentId, executionId, body);
  }

  @Post(':agentId/executions/:executionId/answers')
  answerQuestion(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Body() body: AnswerAgentQuestionRequest) {
    return this.executions.answer(request, 'personal', agentId, executionId, body);
  }

  @Post(':agentId/executions/:executionId/retry')
  retryExecution(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string) {
    return this.executions.retry(request, 'personal', agentId, executionId);
  }

  @Post(':agentId/executions/:executionId/sub-agents/:runId/pause')
  pauseSubAgent(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Param('runId') runId: string) {
    return this.executions.controlSubAgent(request, 'personal', agentId, executionId, runId, 'pause');
  }

  @Post(':agentId/executions/:executionId/sub-agents/:runId/resume')
  resumeSubAgent(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Param('runId') runId: string) {
    return this.executions.controlSubAgent(request, 'personal', agentId, executionId, runId, 'resume');
  }

  @Post(':agentId/executions/:executionId/sub-agents/:runId/cancel')
  cancelSubAgent(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string, @Param('runId') runId: string) {
    return this.executions.controlSubAgent(request, 'personal', agentId, executionId, runId, 'cancel');
  }

  @Post(':agentId/executions/:executionId/cancel')
  cancelExecution(@Req() request: Request, @Param('agentId') agentId: string, @Param('executionId') executionId: string) {
    return this.executions.cancel(request, 'personal', agentId, executionId);
  }

  @Delete(':agentId')
  delete(@Req() request: Request, @Param('agentId') agentId: string) { return this.agents.delete(request, 'personal', agentId); }

  @Patch(':agentId')
  update(@Req() request: Request, @Param('agentId') agentId: string, @Body() body: UpdateAgentRequest) {
    if (body.parentAgentId !== undefined) throw new BadRequestException('Use PATCH /agents/:parentId/sub-agents/:childId to update a private sub-Agent.');
    return this.agents.update(request, 'personal', agentId, body);
  }

}

function parseLastEventId(value: string | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}
