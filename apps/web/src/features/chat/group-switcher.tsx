import type { ReactNode } from 'react';
import { useEffect } from 'react';
import { Link } from '@tanstack/react-router';
import { ChevronDown, Plus, Settings } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@ui-sdk/react/popover';
import type { ConversationSummary } from '@worklite/contracts';
import { Button } from '@/components/ui/button';
import { focusRingInset } from '@/components/ui/interaction';
import { GroupRow } from './group-list';

/** The wide-screen header title that expands the group list on click: pick a group, create one or open the WeChat settings. */
export function GroupSwitcher({ label, items, selected, creating, error, open, onOpenChange, onCreate }: {
  label: ReactNode;
  items: ConversationSummary[] | undefined;
  selected: string | undefined;
  creating: boolean;
  error: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: () => void;
}) {
  useEffect(() => { onOpenChange(false); }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  return <Popover open={open} onOpenChange={onOpenChange}>
    <PopoverTrigger className={`wl-press flex max-w-full items-center gap-1 rounded-sm px-2 py-1 hover:bg-surface-subtle ${focusRingInset}`}>
      <span className="truncate">{label}</span>
      <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </PopoverTrigger>
    <PopoverContent side="bottom" align="start" sideOffset={6}
      className="wl-popup z-50 flex max-h-[70vh] w-[320px] flex-col overflow-hidden rounded-sm border border-border bg-surface shadow-md">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-2 py-1.5">
        <span className="px-2 text-[13px] font-medium">群聊</span>
        <div className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="icon-compact" aria-label="新建群聊" disabled={creating} onClick={onCreate}><Plus /></Button>
          <Button variant="ghost" size="icon-compact" aria-label="微信设置" render={<Link to="/chat" search={{ view: 'channels' }} />}><Settings /></Button>
        </div>
      </div>
      {error ? <p role="alert" className="px-4 py-2 text-sm text-danger">{error}</p> : null}
      {items?.length === 0 ? <p className="px-4 py-6 text-center text-sm text-muted-foreground">还没有群聊</p>
        : <nav aria-label="群聊" className="min-h-0 flex-1 overflow-y-auto">
          {items?.map((item) => <GroupRow key={item.id} item={item} selected={item.id === selected} />)}
        </nav>}
    </PopoverContent>
  </Popover>;
}
