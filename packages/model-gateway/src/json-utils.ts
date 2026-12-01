import { AgentJsonOutputError } from './errors.ts';

export function extractJsonText(text: string): string {
  const parse = (value: string) => {
    try {
      return JSON.stringify(JSON.parse(value));
    } catch {
      return null;
    }
  };

  const exact = parse(text.trim());
  if (exact !== null) return exact;

  const source = text.trim();
  let index = 0;
  while (index < source.length) {
    const opening = source[index];
    if (opening !== '{' && opening !== '[') {
      index += 1;
      continue;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;
    let closingIndex = -1;
    for (let end = index; end < source.length; end += 1) {
      const current = source[end];
      if (inString) {
        if (escaped) escaped = false;
        else if (current === '\\') escaped = true;
        else if (current === '"') inString = false;
        continue;
      }
      if (current === '"') inString = true;
      else if (current === '{' || current === '[') depth += 1;
      else if (current === '}' || current === ']') {
        depth -= 1;
        if (depth === 0) {
          closingIndex = end;
          break;
        }
      }
    }

    if (closingIndex < 0) {
      index += 1;
      continue;
    }

    const candidate = parse(source.slice(index, closingIndex + 1));
    if (candidate !== null) return candidate;

    // Skip the complete candidate rather than retrying nested objects. A nested
    // object is not the requested top-level JSON response even when it parses.
    index = closingIndex + 1;
  }

  throw new AgentJsonOutputError(text);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
