import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { MobileNavigationButton } from '@/components/workspace/mobile-navigation';
import { useMediaQuery } from '@/hooks/use-media-query';
import { ChatHeader } from './chat-header';
import { Conversation } from './conversation';
import { GroupList } from './group-list';
import { conversationsKey, errorText } from './use-conversation-stream';
import { WechatConfiguration } from './wechat-configuration';

const route = getRouteApi('/chat');

/**
 * Wide: group list, run panel and chat side by side. Narrow: one full-screen page at a time, taken from the
 * search params: the list (none), a group (`conversation`), its info (`conversation` and `view: 'info'`) or the WeChat settings.
 */
export function ChatWorkspace() {
  const { view, conversation } = route.useSearch();
  const navigate = route.useNavigate();
  const queryClient = useQueryClient();
  const wide = useMediaQuery('(min-width: 768px)');
  const listVisible = wide || (!conversation && view !== 'channels');
  const query = useQuery({ queryKey: conversationsKey, queryFn: api.conversations, refetchInterval: listVisible ? 5000 : false });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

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

  const list = <GroupList items={query.data} selected={view ? undefined : conversation} creating={creating}
    error={error || (query.error ? errorText(query.error) : '')} leading={wide ? null : <MobileNavigationButton />} onCreate={() => void create()} />;
  const channels = <div className="flex h-full flex-col">
    {wide ? null : <ChatHeader center title="微信设置"
      leading={<Button type="button" variant="ghost" size="icon-compact" aria-label="返回群聊列表" onClick={() => void navigate({ search: {} })}><ChevronLeft /></Button>} />}
    <div className="min-h-0 flex-1 overflow-auto"><WechatConfiguration /></div>
  </div>;

  if (!wide && view === 'channels') return channels;
  if (!wide && !conversation) return list;

  const title = query.data?.find((item) => item.id === conversation)?.title ?? '';
  const content = view === 'channels' ? channels
    : <Conversation key={conversation ?? 'new'} id={conversation} title={title} wide={wide} page={view === 'info' ? 'info' : 'group'}
      onBack={() => void navigate({ search: {} })}
      onOpenInfo={() => void navigate({ search: { conversation, view: 'info' } })}
      onCloseInfo={() => void navigate({ search: { conversation } })}
      onCreated={async (created) => { await navigate({ search: { conversation: created } }); }} />;

  return wide ? <div className="flex h-full min-h-0">
    <aside aria-label="群聊列表" className="w-[280px] shrink-0 border-r border-border">{list}</aside>
    <div className="min-h-0 min-w-0 flex-1">{content}</div>
  </div> : content;
}
