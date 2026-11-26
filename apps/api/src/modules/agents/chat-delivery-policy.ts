export const CHAT_REPLY_POLICY = `Write your final reply directly as assistant text. Include registered attachment references in that reply when needed.
Use send_chat_message for blocking questions, substantive structured progress, interim notes or artifacts. A blocking question waits for the user's answer before work continues. Use stable progress item IDs to update an ongoing report. Execution status, dispatch notices and failure or cancellation fallback belong to the platform.
Keep replies channel-independent. Use the normal reply for conversational clarifications and keep progress updates and final answers distinct.`;

const CHAT_DELIVERY_POLICY = `Agent → Chat delivery policy:
Use send_chat_message to deliver to the bound conversation without waking Chat or writing a user message.
Expression is yours; execution status and dispatch notices belong to the platform. Never claim a state transition by prose.
Default timing: progress for meaningful progress or a direction change; question when a decision is required; result for final delivery; note for clarification; artifact for files/images.
Do not send heartbeats, repeat unchanged status or duplicate the platform dispatch notice. End with a result or explain why there is no output.
Call send_chat_message (format: result) for final delivery and check the receipt before ending the turn. If the result tool cannot deliver, put the actual outcome in the final reply.
A package skills/chat-delivery/SKILL.md or AGENT.md may override timing only. Status ownership, terminal delivery, schema and limits cannot be overridden.
For substantive progress during background work, push concise structured progress items with stable IDs so later updates replace the same items. When work requires a decision or confirmation, call send_chat_message with format: question and supply options when applicable. The platform creates the pending question and binds the user's answer to it. A progress, result or final reply asking for confirmation does not create an answerable question.
Use artifact references for attachments. Produce the same canonical formats for every conversation. Text is limited to 65536 UTF-8 bytes. Channel adapters own formatting, transport limits, native media and interactive controls; do not choose output based on a channel.
Do not speak after terminal delivery. Failures/cancellation and missing results are reported by the platform.`;
export function chatDeliveryPolicy(skills: readonly { name: string; instructions?: string; files?: readonly { path: string; content: string }[] }[]): string {
  const override = skills.find((skill) => skill.name === 'chat-delivery');
  return [CHAT_DELIVERY_POLICY, override ? `Package timing policy (captured for this invocation):\n${override.instructions ?? override.files?.find((file) => file.path === 'SKILL.md')?.content ?? ''}` : ''].filter(Boolean).join('\n\n');
}
