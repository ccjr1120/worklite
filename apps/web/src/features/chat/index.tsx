import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { ChevronLeft, Plus, Settings } from 'lucide-react';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { MobileNavigationButton } from '@/components/workspace/mobile-navigation';
import { useMediaQuery } from '@/hooks/use-media-query';
import { ChatHeader } from './chat-header';
import { Conversation } from './conversation';
import { GroupList } from './group-list';
import { GroupSwitcher } from './group-switcher';
import { clearLastConversation, writeLastConversation } from './last-conversation-storage';
import { conversationsKey, errorText } from './use-conversation-stream';
import { WechatConfiguration } from './wechat-configuration';

const route = getRouteApi('/chat');

/**
 * Wide: run panel and chat side by side, the group list expands from the header title. Narrow: one full-screen page at a time, taken from the
 * search params: the list (none), a group (`conversation`), its info (`conversation` and `view: 'info'`) or the WeChat settings.
 */
export function ChatWorkspace() {
  const { view, conversation } = route.useSearch();
  const navigate = route.useNavigate();
  const queryClient = useQueryClient();
  const wide = useMediaQuery('(min-width: 768px)');
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const listVisible = wide ? switcherOpen : (!conversation && view !== 'channels');
  const query = useQuery({ queryKey: conversationsKey, queryFn: api.conversations, refetchInterval: listVisible ? 5000 : false });
  const [creating, setCreating] = useState(false);
  /** The group entered by a command or a first message: its input takes focus on arrival. A group opened from the list does not (it would pop up the phone keyboard). */
  const [focusTarget, setFocusTarget] = useState<string | null>(null);
  const enter = async (target: string) => { setFocusTarget(target); await navigate({ search: { conversation: target } }); };
  const [error, setError] = useState('');

  // The navigation reopens the group the user was last in.
  useEffect(() => { if (conversation && view !== 'channels') writeLastConversation(conversation); }, [conversation, view]);

  /** The recorded group is gone: forget it and fall back to the default view. */
  const missing = (id: string) => { clearLastConversation(id); if (id === conversation) void navigate({ search: {}, replace: true }); };

  async function create() {
    setCreating(true);
    setError('');
    try {
      const item = await api.createConversation();
      await queryClient.invalidateQueries({ queryKey: conversationsKey });
      await navigate({ search: { conversation: item.id } });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setCreating(false);
    }
  }

  const listError = error || (query.error ? errorText(query.error) : '');
  const list = <GroupList items={query.data} selected={view ? undefined : conversation} creating={creating}
    error={listError} leading={wide ? null : <MobileNavigationButton />} onCreate={() => void create()} />;
  const switcher = (label: string) => <GroupSwitcher label={label} items={query.data} selected={view ? undefined : conversation}
    error={listError} open={switcherOpen} settingsHeader={view === 'channels' ? <div className="flex shrink-0 items-center justify-between border-b border-border px-2 py-1.5">
      <span className="px-2 text-[13px] font-medium">群聊</span>
      <div className="flex items-center gap-1">
        <Button type="button" variant="ghost" size="icon-compact" aria-label="新建群聊" disabled={creating} onClick={() => void create()}><Plus /></Button>
        <Button variant="ghost" size="icon-compact" aria-label="微信设置" render={<Link to="/chat" search={{ view: 'channels' }} />}><Settings /></Button>
      </div>
    </div> : undefined}
    onOpenChange={(open) => { setSwitcherOpen(open); if (open) void queryClient.invalidateQueries({ queryKey: conversationsKey }); }} />;
  const channels = <div className="flex h-full flex-col">
    {wide ? <ChatHeader title={switcher('微信设置')} /> : <ChatHeader center title="微信设置"
      leading={<Button type="button" variant="ghost" size="icon-compact" aria-label="返回群聊列表" onClick={() => void navigate({ search: {} })}><ChevronLeft /></Button>} />}
    <div className="min-h-0 flex-1 overflow-auto"><WechatConfiguration /></div>
  </div>;

  if (!wide && view === 'channels') return channels;
  if (!wide && !conversation) return list;

  const title = query.data?.find((item) => item.id === conversation)?.title ?? '';
  const content = view === 'channels' ? channels
    : <Conversation key={conversation ?? 'new'} id={conversation} title={title} wide={wide} page={view === 'info' ? 'info' : 'group'}
      onCreate={() => void create()} creating={creating} createError={error}
      onBack={() => void navigate({ search: {} })}
      onOpenInfo={() => void navigate({ search: { conversation, view: 'info' } })}
      onCloseInfo={() => void navigate({ search: { conversation } })}
      switcher={wide ? switcher : undefined}
      focusInput={conversation !== undefined && conversation === focusTarget}
      onCreated={enter}
      onMissing={missing}
      onSwitch={enter} />;

  return content;
}
