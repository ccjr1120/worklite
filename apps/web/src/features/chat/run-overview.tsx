import { GROUP_MEMBERS, type GatewayStats, type GroupAgentId, type GroupMemberId } from '@worklite/contracts';
import { useGatewayStatsQuery } from '@/api/queries';
import { Badge } from '@/components/ui/badge';
import { formatTokenCount } from '@/lib/format';
import { MemberAvatar } from './member-avatar';

// Gateway stats default to the last 24h; a fixed epoch `from` widens it to the whole retention window and keeps the query key stable.
const SESSION_TOKEN_FROM = new Date(0).toISOString();
const MEMBER_IDS = Object.keys(GROUP_MEMBERS) as GroupMemberId[];

export type Usage = { status: 'loading' | 'error' | 'ready'; stats?: GatewayStats };

/** The single gateway-stats source for one conversation; unfiltered stats would be workspace-wide, so it only fetches once an id exists. */
export function useConversationUsage(conversationId?: string): Usage {
  const query = useGatewayStatsQuery({ conversationId, from: SESSION_TOKEN_FROM }, Boolean(conversationId));
  if (!conversationId) return { status: 'ready' };
  return query.isError ? { status: 'error' } : query.isPending ? { status: 'loading' } : { status: 'ready', stats: query.data };
}

/** Above the run list: the group's members with their tokens (wide only; narrow already lists them on the info page) and this conversation's total tokens. */
export function RunOverview({ busyAgents, showMembers, usage }: { busyAgents: GroupAgentId[]; showMembers: boolean; usage: Usage }) {
  const tokens = surfaceTokens(usage.stats);
  const others = [...tokens].filter(([surface]) => !(surface in GROUP_MEMBERS));
  const total = usage.stats?.summary.totalTokens;
  const emptyTotal = showMembers ? '♾️' : usage.stats ? '暂无' : '—';
  const totalText = usage.status === 'error' ? '加载失败' : usage.status === 'loading' ? '加载中…' : total ? formatTokenCount(total) : emptyTotal;
  return <div aria-label="群概览" role="region" className="flex shrink-0 flex-col gap-3 border-b border-border p-3">
    {showMembers ? <h2 className="text-sm font-medium">群成员</h2> : null}
    {showMembers ? <ul aria-label="群角色" className="flex flex-col gap-2">
      {MEMBER_IDS.map((agent) => <li key={agent} className="flex min-w-0 items-center gap-1.5 text-xs">
        <MemberAvatar agent={agent} size="sm" />
        <span className="truncate">{GROUP_MEMBERS[agent]}</span>
        {(busyAgents as readonly string[]).includes(agent) ? <Badge variant="info"><span>运行中</span></Badge> : null}
        <span aria-label={`${GROUP_MEMBERS[agent]} Token`} className="ml-auto shrink-0 pl-2 tabular-nums text-muted-foreground">{tokenText(usage, tokens.get(agent), '♾️')}</span>
      </li>)}
      {others.map(([surface, value]) => <li key={surface} className="flex min-w-0 items-center gap-1.5 text-xs">
        <span className="truncate text-muted-foreground">{surface}</span>
        <span aria-label={`${surface} Token`} className="ml-auto shrink-0 pl-2 tabular-nums text-muted-foreground">{formatTokenCount(value)}</span>
      </li>)}
    </ul> : null}
    <div className="flex items-baseline justify-between gap-2 text-xs">
      <span className="text-muted-foreground" title="保留期内累计">会话累计 Token</span>
      <span role="status" aria-label="会话 Token 总量" className="truncate font-medium tabular-nums">{totalText}</span>
    </div>
  </div>;
}

/** Gateway attribution surfaces are the member ids ('chat' | 'coder' | 'miniprogram'); Fast Router runs no model turn and has no surface. */
export function surfaceTokens(stats: GatewayStats | undefined): Map<string, number> {
  const tokens = new Map<string, number>();
  for (const group of stats?.attribution?.groups ?? []) {
    if (group.surface && group.totalTokens) tokens.set(group.surface, (tokens.get(group.surface) ?? 0) + group.totalTokens);
  }
  return tokens;
}

export function tokenText(usage: Usage, value: number | undefined, empty = '—'): string {
  if (usage.status === 'error') return '—';
  if (usage.status === 'loading') return '…';
  return value ? formatTokenCount(value) : empty;
}
