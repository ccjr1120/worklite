import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { executionFailure } from './agent-execution-failure';

describe('Gateway failure reporting', () => {
  it('reports Gateway outages accurately for ordinary model turns', () => {
    expect(executionFailure(new ServiceUnavailableException('WorkLite Gateway is unavailable.')).code).toBe('provider_request');
  });
});
