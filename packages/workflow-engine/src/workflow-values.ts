export function readWorkflowOutputPath(output: unknown, path: string): { exists: boolean; value: unknown } {
  const normalized = path.trim().replace(/^\$\.?/, '');
  if (!normalized) return { exists: true, value: output };
  let current = output;
  for (const segment of normalized.split('.')) {
    if (Array.isArray(current) && /^\d+$/.test(segment)) {
      const index = Number(segment);
      if (index >= current.length) return { exists: false, value: undefined };
      current = current[index];
      continue;
    }
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, segment)) return { exists: false, value: undefined };
    current = (current as Record<string, unknown>)[segment];
  }
  return { exists: true, value: current };
}

export function asWorkflowRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
