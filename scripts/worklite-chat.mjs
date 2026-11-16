#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const CHAT_AGENT_ID = 'agt_system_helper_chat';
const CHANNEL_ID = 'cli';
const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const currentPath = join(projectRoot, '.data', 'deployment', 'runtime', 'current.json');
const sessionPath = join(homedir(), '.worklite', 'cli', 'last-conversation.json');

function apiBaseUrl() {
  if (!existsSync(currentPath)) throw new Error('WorkLite is not running. Run `worklite start` first.');
  const current = JSON.parse(readFileSync(currentPath, 'utf8'));
  const port = current.ports?.[1];
  if (!port) throw new Error('Could not determine the WorkLite API port from the deployment state.');
  return `http://127.0.0.1:${port}/api`;
}

function loadConversationId() {
  if (!existsSync(sessionPath)) return null;
  try { return JSON.parse(readFileSync(sessionPath, 'utf8')).conversationId ?? null; } catch { return null; }
}

function saveConversationId(conversationId) {
  mkdirSync(dirname(sessionPath), { recursive: true });
  writeFileSync(sessionPath, JSON.stringify({ conversationId }));
}

async function apiFetch(baseUrl, path, init) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), 'X-Chat-Channel': CHANNEL_ID, ...init?.headers },
  });
  if (!response.ok) {
    let message = `Request failed: ${response.status}`;
    try { const body = await response.json(); if (body.message) message = Array.isArray(body.message) ? body.message.join(', ') : body.message; } catch { /* keep status message */ }
    throw new Error(message);
  }
  if (response.status === 204) return undefined;
  const text = await response.text();
  return text.trim() ? JSON.parse(text) : undefined;
}

async function resolveConversation(baseUrl, forceNew) {
  const stored = !forceNew && loadConversationId();
  if (!stored) return null;
  try {
    const view = await apiFetch(baseUrl, `/chat/conversations/${encodeURIComponent(stored)}`);
    if (!view?.execution || view.conversation?.state === 'terminated') return null;
    return { id: stored, execution: view.execution };
  } catch { return null; }
}

function printMessage(content) {
  process.stdout.write(`\n${content}\n\n`);
}

function openEventStream(baseUrl, executionId, onEvent) {
  let stopped = false;
  let controller;
  (async () => {
    while (!stopped) {
      controller = new AbortController();
      try {
        const response = await fetch(`${baseUrl}/agents/${encodeURIComponent(CHAT_AGENT_ID)}/executions/${encodeURIComponent(executionId)}/events?afterSequence=0`, {
          headers: { Accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) throw new Error(`event stream failed: ${response.status}`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
            if (!dataLine) continue;
            try { onEvent(JSON.parse(dataLine.slice(6))); } catch { /* skip malformed frame */ }
          }
        }
      } catch { /* reconnect below unless stopped */ }
      if (!stopped) await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  })();
  return () => { stopped = true; controller?.abort(); };
}

export async function run({ forceNew = false } = {}) {
  const baseUrl = apiBaseUrl();
  const shown = new Set();
  let executionId = null;
  let pendingQuestionId;
  let closeStream = () => undefined;

  const resumed = await resolveConversation(baseUrl, forceNew);
  if (resumed) {
    executionId = resumed.id;
    pendingQuestionId = resumed.execution.pendingQuestion?.id;
    for (const message of resumed.execution.messages) {
      shown.add(message.id);
      printMessage(message.role === 'user' ? `> ${message.content}` : message.content);
    }
  } else if (forceNew) {
    saveConversationId(undefined);
  }

  const handleEvent = (event) => {
    const data = event?.data;
    if (data?.kind !== 'agent_message' || shown.has(data.messageId)) return;
    shown.add(data.messageId);
    if (data.format === 'question') pendingQuestionId = data.messageId;
    printMessage(data.content);
  };
  if (executionId) closeStream = openEventStream(baseUrl, executionId, handleEvent);

  console.log('WorkLite CLI chat. Type your message, /new for a new conversation, /exit to quit.');
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' });
  rl.prompt();
  rl.on('line', async (line) => {
    const text = line.trim();
    if (!text) { rl.prompt(); return; }
    if (text === '/exit') { rl.close(); return; }
    if (text === '/new') {
      closeStream();
      executionId = null;
      pendingQuestionId = undefined;
      shown.clear();
      saveConversationId(undefined);
      console.log('Started a new conversation.');
      rl.prompt();
      return;
    }
    try {
      const body = { submissionId: `cli_${crypto.randomUUID()}`, message: text, target: { kind: 'conversation' }, executionId, ...(pendingQuestionId ? { questionId: pendingQuestionId } : {}) };
      const result = await apiFetch(baseUrl, '/chat/dispatch', { method: 'POST', body: JSON.stringify(body) });
      if (result.reference?.kind !== 'conversation') throw new Error('The conversation did not return an execution.');
      pendingQuestionId = undefined;
      if (result.reference.executionId !== executionId) {
        closeStream();
        executionId = result.reference.executionId;
        saveConversationId(executionId);
        closeStream = openEventStream(baseUrl, executionId, handleEvent);
      }
    } catch (error) {
      console.error(`Error: ${error.message}`);
    }
    rl.prompt();
  });
  rl.on('SIGINT', () => { console.log(); rl.close(); });
  await new Promise((resolve) => rl.on('close', resolve));
  closeStream();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  run({ forceNew: process.argv.includes('--new') }).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
