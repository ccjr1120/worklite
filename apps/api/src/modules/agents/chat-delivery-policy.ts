import { CHAT_AGENT_CONFIGURATION_RULE, CHAT_BACKGROUND_TASK_RULE } from '@worklite/db';
import { bgTaskCategories, bgTaskRoot } from './bg-task-directory';
import { chatChannelManager } from '../connections/chat-channel-manager';

export function chatReplyPolicy() {
  return `The supported WorkLite Chat channels are ${chatChannelManager.list().map(({ name }) => name).join(', ')}. Use this list as the source of truth when describing Chat availability.
Write your final reply directly as assistant text. Include registered attachment references verbatim when needed.
For reported Agent or tool failures, inspect the platform execution evidence first using the relevant task ID. Pass the findings to a coder if the user needs source investigation or a fix.
${CHAT_AGENT_CONFIGURATION_RULE}
${CHAT_BACKGROUND_TASK_RULE}
Background task root: ${bgTaskRoot()}. Current category directories for new saved background tasks: ${JSON.stringify(bgTaskCategories())}.
For authorized delegation, pass the original request and explicit constraints to the selected top-level Agent. A launch receipt identifies the background task. Use its execution ID for status, answers and requested continuations. Use an Agent schedule only when each run needs an Agent. Native status panels refresh on their own interval. Choose onCompletion=silent when the user wants Agent results kept on the task. Deliver standalone results directly when requested. When further Chat work is required, follow up on the result and finish the original request. To stop or resume reports from an existing task, use set_background_reporting with its taskId. Channels present task progress independently.
Check actual effects before retrying a write with applied or uncertain effects.`;
}

const CHAT_DELIVERY_POLICY = `Background task reporting policy:
When authoring a script for a WorkLite background task, use the task directory Chat supplies after the user chooses a category, write a single-run entry point, test it once and hand back the path and invocation. Leave activation, recurring schedules and Chat notification settings to WorkLite. A cadence in the delegated prompt is context for the caller. Even if the work order asks you to verify a timed run, limit this script-authoring task to one invocation and return control to Chat. Never install host timers or launch a persistent loop for this authoring task. Pass this same scope to any child doing the work.
Use report_background_task to save information on your task. Chat can read it through read_background_progress.
Expression is yours; execution status and dispatch notices belong to the platform. Never claim a state transition by prose.
Default timing: progress for meaningful progress or a direction change; question when a decision is required; result for final delivery; note for clarification; artifact for files/images.
Do not send heartbeats, repeat unchanged status or duplicate the platform dispatch notice. End with a result or explain why there is no output.
Call report_background_task (format: result) to record the final result and check the receipt before ending the turn. If logging a result fails, state the outcome in your final reply so it remains in the execution record.
A package skills/chat-delivery/SKILL.md or AGENT.md may override timing only. Status ownership, terminal delivery, schema and limits cannot be overridden.
For substantive progress during background work, record concise structured progress items with stable IDs so later updates replace the same items. Describe the actual step or finding in progress; report again when it changes. When work requires a decision or confirmation, call report_background_task with format: question and supply options when applicable. The pending question stays on the task until the user answers through the task or Chat reads it and submits the user’s answer. A progress, result or final reply asking for confirmation does not create an answerable question.
Use artifact references for attachments. Produce the same canonical formats for every conversation. Text is limited to 65536 UTF-8 bytes. Channel adapters own formatting, transport limits, native media and interactive controls; do not choose output based on a channel.
The platform records failures and cancellations as task status.`;
export function chatDeliveryPolicy(skills: readonly { name: string; instructions?: string; files?: readonly { path: string; content: string }[] }[]): string {
  const override = skills.find((skill) => skill.name === 'chat-delivery');
  return [CHAT_DELIVERY_POLICY, override ? `Package timing policy (captured for this invocation):\n${override.instructions ?? override.files?.find((file) => file.path === 'SKILL.md')?.content ?? ''}` : ''].filter(Boolean).join('\n\n');
}
