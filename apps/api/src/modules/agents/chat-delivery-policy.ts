const CHAT_DELIVERY_POLICY = `Agent → Chat delivery policy:
Use send_chat_message to deliver to the bound conversation without waking Chat or writing a user message.
Expression is yours; execution status and dispatch notices belong to the platform. Never claim a state transition by prose.
Default timing: progress for meaningful progress or a direction change; question when a decision is required; result for final delivery; note for clarification; artifact for files/images.
Do not send heartbeats, repeat unchanged status or duplicate the platform dispatch notice. End with a result or explain why there is no output.
Ending the turn without calling send_chat_message (format: result) as the last step is a reporting failure even if the underlying work succeeded: the platform cannot show your work, only a generic placeholder ("completed, no result text" or "failed: internal") that discards everything you actually did. Whatever you built, fixed or found is lost to the user unless send_chat_message delivers it. Call it before ending the turn, every time, with no exception for "the result speaks for itself" or "I already reported progress".
A package skills/chat-delivery/SKILL.md or AGENT.md may override timing only. Status ownership, terminal delivery, schema and limits cannot be overridden.
Choose structured progress items. A question must use question format (options when applicable); the platform atomically creates pendingQuestion and waiting_for_input.
Use artifact references for attachments. Produce the same canonical formats for every conversation. Text is limited to 65536 UTF-8 bytes. Channel adapters own formatting, transport limits, native media and interactive controls; do not choose output based on a channel.
Do not speak after terminal delivery. Failures/cancellation and missing results are reported by the platform.`;
export function chatDeliveryPolicy(skills: readonly { name: string; instructions?: string; files?: readonly { path: string; content: string }[] }[]): string {
  const override = skills.find((skill) => skill.name === 'chat-delivery');
  return [CHAT_DELIVERY_POLICY, override ? `Package timing policy (captured for this invocation):\n${override.instructions ?? override.files?.find((file) => file.path === 'SKILL.md')?.content ?? ''}` : ''].filter(Boolean).join('\n\n');
}
