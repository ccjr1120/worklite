import { useNavigate } from '@tanstack/react-router';
import { KeyRound, MessageSquareText, ScrollText } from 'lucide-react';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { chatEntrySearch } from '@/features/chat/last-conversation-storage';

function CommandMenu({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();

  function closeAndGo(run: () => void) {
    onOpenChange(false);
    run();
  }

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput placeholder="搜索 Agent 和目标…" />
      <CommandList>
        <CommandEmpty>没有匹配的目标。</CommandEmpty>
        <CommandGroup heading="导航">
          <CommandItem label="Group Chat" onSelect={() => closeAndGo(() => void navigate({ to: '/chat', search: chatEntrySearch() }))}><MessageSquareText className="size-4" />Group Chat</CommandItem>
          <CommandItem label="模型提供商" onSelect={() => closeAndGo(() => void navigate({ to: '/model-providers' }))}>
            <KeyRound className="size-4" /> 模型提供商
          </CommandItem>
          <CommandItem label="日志" onSelect={() => closeAndGo(() => void navigate({ to: '/logs', search: { tab: 'statistics', range: '24h' } }))}>
            <ScrollText className="size-4" /> 日志
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}

export { CommandMenu };
