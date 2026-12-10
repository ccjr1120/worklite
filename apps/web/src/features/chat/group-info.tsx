import type { ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';
import { GROUP_MEMBERS, type GroupAgentId, type GroupMemberId } from '@worklite/contracts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ChatHeader } from './chat-header';
import { MemberAvatar } from './member-avatar';
import { surfaceTokens, tokenText, type Usage } from './run-overview';

/** The group info page: all members including Fast Router, then the run panel. */
export function GroupInfo({ busyAgents, usage, panel, onBack }: { busyAgents: GroupAgentId[]; usage: Usage; panel: ReactNode; onBack: () => void }) {
  const tokens = surfaceTokens(usage.stats);
  return <div className="flex h-full min-h-0 flex-col">
    <ChatHeader center title="群聊信息"
      leading={<Button type="button" variant="ghost" size="icon-compact" aria-label="返回群聊" onClick={onBack}><ChevronLeft /></Button>} />
    <ul aria-label="群成员" className="flex shrink-0 flex-col gap-3 border-b border-border bg-surface px-4 py-4">
      {(Object.keys(GROUP_MEMBERS) as GroupMemberId[]).map((agent) => <li key={agent} className="flex min-w-0 items-center gap-2">
        <MemberAvatar agent={agent} size="sm" />
        <span className="truncate text-sm">{GROUP_MEMBERS[agent]}</span>
        {(busyAgents as readonly string[]).includes(agent) ? <Badge variant="info"><span>运行中</span></Badge> : null}
        <span aria-label={`${GROUP_MEMBERS[agent]} Token`} className="ml-auto shrink-0 pl-2 text-xs tabular-nums text-muted-foreground">{tokenText(usage, tokens.get(agent))}</span>
      </li>)}
    </ul>
    {panel}
  </div>;
}
