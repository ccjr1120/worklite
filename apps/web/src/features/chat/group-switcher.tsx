import type { ReactNode } from 'react';
import { useEffect } from 'react';
import { Link } from '@tanstack/react-router';
import { ChevronDown, Settings } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@ui-sdk/react/popover';
import type { ConversationSummary } from '@worklite/contracts';
import { Button } from '@/components/ui/button';
import { focusRingInset } from '@/components/ui/interaction';
import { GroupRow } from './group-list';

/** The wide-screen title opens the group list and the WeChat settings link. */
export function GroupSwitcher({ label, items, selected, error, open, onOpenChange, settingsHeader }: {
  label: ReactNode;
  items: ConversationSummary[] | undefined;
  selected: string | undefined;
  error: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  settingsHeader?: ReactNode;
}) {
  useEffect(() => { onOpenChange(false); }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  return <Popover open={open} onOpenChange={onOpenChange}>
    <PopoverTrigger className={`wl-press flex max-w-full items-center gap-1 rounded-sm px-2 py-1 hover:bg-surface-subtle ${focusRingInset}`}>
      <span className="truncate">{label}</span>
      <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </PopoverTrigger>
    <PopoverContent side="bottom" align="start" sideOffset={6}
      className="wl-popup z-50 flex max-h-[70vh] w-[320px] flex-col overflow-hidden rounded-sm border border-border bg-surface shadow-md">
      {settingsHeader}
      {error ? <p role="alert" className="px-4 py-2 text-sm text-danger">{error}</p> : null}
      {items?.length === 0 ? <p className="px-4 py-6 text-center text-sm text-muted-foreground">还没有群聊</p>
        : <nav aria-label="群聊" className="min-h-0 flex-1 overflow-y-auto">
          {items?.map((item) => <GroupRow key={item.id} item={item} selected={item.id === selected} />)}
        </nav>}
      {settingsHeader ? null : <div className="shrink-0 border-t border-border p-2">
        <Button variant="ghost" size="compact" className="w-full justify-start"
          render={<Link to="/chat" search={{ view: 'channels' }} onClick={() => onOpenChange(false)} />}>
          <Settings />微信设置
        </Button>
      </div>}
    </PopoverContent>
  </Popover>;
}
