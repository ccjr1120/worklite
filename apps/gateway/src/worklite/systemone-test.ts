export const SYSTEM_ONE_TEST_INPUT = {
  state: { message: 'WorkLite provider connection test' },
  questions: { connection: { type: 'noul' as const, instructions: 'Does `message` contain text?' } },
};

type SystemOneTestOutput = {
  answers: {
    connection: {
      type: 'noul';
      noul: number;
    };
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
};

function tokenValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parseSystemOneTestOutput(payload: unknown): SystemOneTestOutput | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const answers = (payload as Record<string, unknown>).answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const connection = (answers as Record<string, unknown>).connection;
  if (!connection || typeof connection !== 'object' || Array.isArray(connection)) return null;
  const answer = connection as Record<string, unknown>;
  if (answer.type !== 'noul' || typeof answer.noul !== 'number' || !Number.isFinite(answer.noul)) return null;

  const usage = (payload as Record<string, unknown>).usage;
  const usageRecord = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage as Record<string, unknown> : undefined;
  const inputTokens = tokenValue(usageRecord?.input_tokens);
  const outputTokens = tokenValue(usageRecord?.output_tokens);
  const totalTokens = tokenValue(usageRecord?.total_tokens);
  const output: SystemOneTestOutput = {
    answers: { connection: { type: 'noul', noul: answer.noul } },
  };
  if (inputTokens !== null || outputTokens !== null || totalTokens !== null) {
    output.usage = {
      ...(inputTokens !== null ? { input_tokens: inputTokens } : {}),
      ...(outputTokens !== null ? { output_tokens: outputTokens } : {}),
      ...(totalTokens !== null ? { total_tokens: totalTokens } : {}),
    };
  }
  return output;
}
