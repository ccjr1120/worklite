/**
 * Usage attribution as the Gateway sees it: the surfaces a request can be charged to,
 * the headers that carry them, and the one function that decides a request's surface.
 *
 * The Gateway is a vendored fork with no dependency on the WorkLite workspace, so the
 * surface list is restated here. `packages/model-gateway/src/attribution.ts` emits
 * these headers and must stay in step with this list.
 */
const GATEWAY_SURFACES = [
  'chat',
  'coder',
  'miniprogram',
  'ops',
  'books',
  'router',
  'provider_test',
  'external',
  'unattributed',
] as const;

export type GatewaySurface = (typeof GATEWAY_SURFACES)[number];

export type GatewayAttribution = {
  surface: GatewaySurface;
  conversationId: string | null;
  executor: string | null;
};

export const UNATTRIBUTED_SURFACE: GatewaySurface = 'unattributed';

function isSurface(value: string | null): value is GatewaySurface {
  return value !== null && (GATEWAY_SURFACES as readonly string[]).includes(value);
}

type HeaderReader = (name: string) => string | null;

/**
 * Reads attribution from a request's headers. The surface is always decided: an
 * explicit `x-worklite-surface`, else 'unattributed' — so an
 * unattributed request is visible as its own group instead of being absent.
 */
export function readAttribution(header: HeaderReader): GatewayAttribution {
  const declared = header('x-worklite-surface');
  return {
    surface: isSurface(declared) ? declared : UNATTRIBUTED_SURFACE,
    conversationId: header('x-worklite-conversation-id'),
    executor: header('x-worklite-executor'),
  };
}

/** The dimensions `requestStats` can group its attribution breakdown by. */
const GATEWAY_STATS_GROUP_BYS = ['surface', 'conversation', 'executor'] as const;

export type GatewayStatsGroupBy = (typeof GATEWAY_STATS_GROUP_BYS)[number];

export function isStatsGroupBy(value: unknown): value is GatewayStatsGroupBy {
  return typeof value === 'string' && (GATEWAY_STATS_GROUP_BYS as readonly string[]).includes(value);
}
