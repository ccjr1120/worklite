import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import { Menu } from 'lucide-react';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useMediaQuery } from '@/hooks/use-media-query';
import { cn } from '@/lib/utils';
import { Conversation } from './conversation';
import { conversationsKey, errorText } from './use-conversation-stream';
import { WechatConfiguration } from './wechat-configuration';

const route = getRouteApi('/chat');

export function ChatWorkspace() {
  const { view, conversation } = route.useSearch();
  const query = useQuery({ queryKey: conversationsKey, queryFn: api.conversations });
  const navigate = route.useNavigate();
  const queryClient = useQueryClient();
  const wide = useMediaQuery('(min-width: 768px)');
  const [listOpen, setListOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  async function create() {
    setCreating(true);
    setError('');
    try {
      const item = await api.createConversation();
      await queryClient.invalidateQueries({ queryKey: conversationsKey });
      await navigate({ search: { conversation: item.id } });
      setListOpen(false);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setCreating(false);
    }
  }

  const list = <>
    <div className="flex gap-2 p-3">
      <Button type="button" size="compact" onClick={() => void create()} disabled={creating}>新建对话</Button>
      <Link to="/chat" search={{ view: 'channels' }} onClick={() => setListOpen(false)} className="self-center rounded px-2 py-1 text-sm hover:bg-surface-subtle">微信设置</Link>
    </div>
    {error || query.error ? <p role="alert" className="px-3 text-sm text-danger">{error || errorText(query.error)}</p> : null}
    <nav aria-label="会话" className="flex flex-col gap-1 overflow-auto px-3 pb-3">
      {query.data?.map((item) => <Link key={item.id} to="/chat" search={{ conversation: item.id }} onClick={() => setListOpen(false)}
        aria-current={item.id === conversation && !view ? 'page' : undefined}
        className={cn('truncate rounded-md px-2 py-1.5 text-sm hover:bg-surface-subtle', item.id === conversation && !view && 'bg-surface-subtle font-medium')}>
        {item.title || '新对话'}
      </Link>)}
    </nav>
  </>;
  const title = query.data?.find((item) => item.id === conversation)?.title ?? '';

  return <div className="flex h-full min-h-0 flex-col md:flex-row">
    {wide ? <aside className="flex w-56 shrink-0 flex-col border-r border-border">{list}</aside>
      : <Sheet open={listOpen} onOpenChange={setListOpen}>
        <SheetContent side="left" aria-describedby={undefined}>
          <SheetHeader><SheetTitle>会话列表</SheetTitle></SheetHeader>
          {list}
        </SheetContent>
      </Sheet>}
    <div className="min-h-0 min-w-0 flex-1">
      {view === 'channels' ? <div className="flex h-full flex-col">
        {wide ? null : <header className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2">
          <Button type="button" variant="ghost" size="icon-compact" aria-label="会话列表" onClick={() => setListOpen(true)}><Menu /></Button>
        </header>}
        <div className="min-h-0 flex-1 overflow-auto"><WechatConfiguration /></div>
      </div>
        : <Conversation key={conversation ?? 'new'} id={conversation} title={title} wide={wide} onOpenList={() => setListOpen(true)}
          onCreated={async (created) => { await navigate({ search: { conversation: created } }); }} />}
    </div>
  </div>;
}
