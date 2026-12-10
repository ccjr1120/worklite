import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { Plus, Settings } from 'lucide-react';
import { GROUP_MEMBERS, type ConversationSummary } from '@worklite/contracts';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ChatHeader } from './chat-header';
import { GroupAvatar } from './member-avatar';
import { formatListTime } from './time';

export function previewLine(last: NonNullable<ConversationSummary['lastMessage']>): string {
  return `${last.author === 'user' ? '我' : GROUP_MEMBERS[last.author]}: ${last.text}`;
}

export function GroupRow({ item, selected }: { item: ConversationSummary; selected: boolean }) {
  return <Link to="/chat" search={{ conversation: item.id }} aria-current={selected ? 'page' : undefined}
    className={cn('flex h-[68px] w-full items-center gap-3 border-b border-border px-4 text-left hover:bg-surface-subtle active:bg-surface-subtle', selected && 'bg-surface-subtle')}>
    <GroupAvatar />
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-[15px] font-medium">{item.title || '新群聊'}</span>
        {item.lastMessage ? <time dateTime={item.lastMessage.createdAt} className="shrink-0 text-xs text-muted-foreground">{formatListTime(item.lastMessage.createdAt)}</time> : null}
      </span>
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">{item.lastMessage ? previewLine(item.lastMessage) : ''}</span>
        {item.busyAgents.length ? <span role="img" aria-label="运行中" className="size-2 shrink-0 rounded-full bg-info" /> : null}
      </span>
    </span>
  </Link>;
}

/** The group list with its header: title, new group and the WeChat settings. `leading` hosts the app navigation button on narrow screens. */
export function GroupList({ items, selected, creating, error, leading, onCreate }: {
  items: ConversationSummary[] | undefined;
  selected: string | undefined;
  creating: boolean;
  error: string;
  leading?: ReactNode;
  onCreate: () => void;
}) {
  return <div className="flex h-full min-h-0 flex-col">
    <ChatHeader title="群聊"
      leading={<>
        {leading}
        <Button type="button" variant="ghost" size="icon-compact" aria-label="新建群聊" disabled={creating} onClick={onCreate}><Plus /></Button>
      </>}
      trailing={<Button variant="ghost" size="icon-compact" aria-label="微信设置" render={<Link to="/chat" search={{ view: 'channels' }} />}><Settings /></Button>} />
    {error ? <p role="alert" className="px-4 py-2 text-sm text-danger">{error}</p> : null}
    {items?.length === 0 ? <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
      <p className="text-sm text-muted-foreground">还没有群聊</p>
      <Button type="button" size="compact" disabled={creating} onClick={onCreate}>新建群聊</Button>
    </div>
      : <nav aria-label="群聊" className="min-h-0 flex-1 overflow-y-auto">
        {items?.map((item) => <GroupRow key={item.id} item={item} selected={item.id === selected} />)}
      </nav>}
  </div>;
}
