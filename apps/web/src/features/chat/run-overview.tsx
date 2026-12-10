import { GROUP_MEMBERS, type GroupAgentId, type GroupMemberId } from '@worklite/contracts';
import { useGatewayStatsQuery } from '@/api/queries';
import { Badge } from '@/components/ui/badge';
import { formatTokenCount } from '@/lib/format';
import { MemberAvatar } from './member-avatar';

// Gateway stats default to the last 24h; a fixed epoch `from` widens it to the whole retention window and keeps the query key stable.
const SESSION_TOKEN_FROM = new Date(0).toISOString();

/** Above the run list: the group's members (wide only; narrow already lists them on the info page) and this conversation's total tokens. */
export function RunOverview({ conversationId, busyAgents, showMembers }: { conversationId?: string; busyAgents: GroupAgentId[]; showMembers: boolean }) {
  return <div aria-label="群概览" role="region" className="flex shrink-0 flex-col gap-3 border-b border-border p-3">
    {showMembers ? <ul aria-label="群角色" className="flex flex-wrap gap-x-3 gap-y-2">
      {(Object.keys(GROUP_MEMBERS) as GroupMemberId[]).map((agent) => <li key={agent} className="flex min-w-0 items-center gap-1.5">
        <MemberAvatar agent={agent} size="sm" />
        <span className="truncate text-xs">{GROUP_MEMBERS[agent]}</span>
        {(busyAgents as readonly string[]).includes(agent) ? <Badge variant="info"><span>运行中</span></Badge> : null}
      </li>)}
    </ul> : null}
    <div className="flex items-baseline justify-between gap-2 text-xs">
      <span className="text-muted-foreground" title="保留期内累计">会话累计 Token</span>
      {conversationId ? <SessionTokens conversationId={conversationId} /> : <span role="status" aria-label="会话 Token 总量">—</span>}
    </div>
  </div>;
}

// Unfiltered stats would be workspace-wide, so this only mounts once a conversation id exists.
function SessionTokens({ conversationId }: { conversationId: string }) {
  const stats = useGatewayStatsQuery({ conversationId, from: SESSION_TOKEN_FROM });
  const total = stats.data?.summary.totalTokens;
  const text = stats.isError ? '加载失败' : stats.isPending ? '加载中…' : total ? formatTokenCount(total) : '暂无';
  return <span role="status" aria-label="会话 Token 总量" className="truncate font-medium tabular-nums">{text}</span>;
}
