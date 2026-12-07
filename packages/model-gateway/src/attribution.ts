import type { GatewaySurface } from '@worklite/contracts';

/**
 * Gateway usage attribution: the platform features a model request can be charged to,
 * and the headers that carry that charge to the Gateway.
 *
 * Attribution is deliberately coarse and total. Every WorkLite code path that reaches
 * the Gateway declares exactly one surface, and the Gateway records a request that
 * declares none as `unattributed` rather than letting it join another surface's
 * totals. `apps/gateway/src/worklite/attribution.ts` reads these headers when it records the request.
 */
export type { GatewaySurface } from '@worklite/contracts';

export type GatewayCorrelation = {
  surface: GatewaySurface;
  /** Chat conversation the request belongs to. */
  conversationId?: string;
  /** Engine that issued the request on a background task. */
  executor?: 'claude' | 'codex';
};

/** Renders a correlation as the request headers the Gateway records it from. */
export function gatewayAttributionHeaders(correlation: GatewayCorrelation | undefined): Record<string, string> {
  if (!correlation) return {};
  const optional: Array<[string, string | undefined]> = [
    ['x-worklite-conversation-id', correlation.conversationId],
    ['x-worklite-executor', correlation.executor],
  ];
  return {
    'x-worklite-surface': correlation.surface,
    ...Object.fromEntries(optional.flatMap(([name, value]) => {
      const trimmed = value?.trim();
      return trimmed ? [[name, trimmed]] : [];
    })),
  };
}
