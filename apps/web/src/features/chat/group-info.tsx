import type { ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';
import { GROUP_MEMBERS, type GroupAgentId, type GroupMemberId } from '@worklite/contracts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ChatHeader } from './chat-header';
import { MemberAvatar } from './member-avatar';

/** The group info page: all members including Fast Router, then the run panel. */
export function GroupInfo({ busyAgents, panel, onBack }: { busyAgents: GroupAgentId[]; panel: ReactNode; onBack: () => void }) {
  return <div className="flex h-full min-h-0 flex-col">
    <ChatHeader center title="群聊信息"
      leading={<Button type="button" variant="ghost" size="icon-compact" aria-label="返回群聊" onClick={onBack}><ChevronLeft /></Button>} />
    <ul aria-label="群成员" className="flex shrink-0 flex-wrap gap-x-5 gap-y-3 border-b border-border bg-surface px-4 py-4">
      {(Object.keys(GROUP_MEMBERS) as GroupMemberId[]).map((agent) => <li key={agent} className="flex w-16 flex-col items-center gap-1.5">
        <MemberAvatar agent={agent} size="lg" />
        <span className="max-w-full truncate text-xs">{GROUP_MEMBERS[agent]}</span>
        {(busyAgents as readonly string[]).includes(agent) ? <Badge variant="info"><span>运行中</span></Badge> : null}
      </li>)}
    </ul>
    {panel}
  </div>;
}
