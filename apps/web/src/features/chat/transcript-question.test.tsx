import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/i18n/config';
import type { AgentExecutionView } from '@worklite/contracts';
import { AssistantTurn, buildTimeline, QuestionNote } from './transcript';

afterEach(cleanup);

describe('Agent question transcript ownership', () => {
  it('shows one active question with its answer controls and one historical question after answering', () => {
    const createdAt = '2026-11-15T00:00:00Z';
    const question = { id: 'question', question: '继续实施？', options: ['继续'], createdAt };
    const message = { id: question.id, role: 'assistant', content: question.question, createdAt,
      agentMessage: { format: 'question', payload: { question: question.question, options: question.options }, executionId: 'worker', agentName: 'coder', seq: 1, late: false } };
    const execution = { messages: [message], toolCalls: [] } as unknown as AgentExecutionView;
    const sources = { execution, submissions: [], workflowRun: null, receipts: [], question, cancelled: false, failed: false };
    const active = buildTimeline(sources);
    expect(active.map((entry) => entry.kind)).toEqual(['question']);
    const onAnswer = vi.fn();
    render(<QuestionNote question={question} onAnswer={onAnswer} busy={false} />);
    expect(screen.getAllByText(question.question)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    expect(onAnswer).toHaveBeenCalledWith('继续');
    cleanup();
    const settled = buildTimeline({ ...sources, question: null });
    expect(settled.map((entry) => entry.kind)).toEqual(['assistant']);
    const entry = settled[0];
    if (entry.kind !== 'assistant') throw new Error('Missing historical turn');
    render(<AssistantTurn segments={entry.segments} working={false} markdownEnabled={false} />);
    expect(screen.getAllByText(question.question)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '继续' })).toBeNull();
  });
});
