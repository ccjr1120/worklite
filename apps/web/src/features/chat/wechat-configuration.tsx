import { LoaderCircle, LogIn, Unplug } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '@/api/client';
import { useChatChannelConfigurationQuery } from '@/api/queries';
import { queryClient } from '@/lib/query-client';
import { StatusBadge } from '@/components/status-badge';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';

const configurationKey = ['chat-channel-configuration', 'wechat'] as const;

const WECHAT_STATUS_LABELS: Record<string, string> = {
  disconnected: '未连接',
  connecting: '正在连接微信',
  connected: '已连接微信',
  error: '微信连接失败',
};

const WECHAT_LOGIN_STATUS_LABELS: Record<string, string> = {
  pending: '等待微信扫码',
  scanned: '已扫码，请在微信中确认登录',
  confirmed: '登录成功',
  expired: '二维码已过期，请重新扫码。',
  error: '扫码登录失败，请重试。',
};

export function WechatConfiguration() {
  const query = useChatChannelConfigurationQuery('wechat');
  const connection = query.data?.wechat;
  const [userId, setUserId] = useState('');
  const [busy, setBusy] = useState<'login' | 'cancel' | 'disconnect' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [qr, setQr] = useState('');
  const [qrFailed, setQrFailed] = useState(false);
  const login = connection?.login;
  const loginOpen = login?.status === 'pending' || login?.status === 'scanned';

  useEffect(() => { setUserId(connection?.allowedUserId ?? ''); }, [connection?.allowedUserId]);
  useEffect(() => {
    setQr(''); setQrFailed(false);
    const qrCodeUrl = login?.qrCodeUrl;
    if (!loginOpen || !qrCodeUrl) return;
    let cancelled = false;
    void import('qrcode')
      .then(({ default: QRCode }) => { if (!cancelled) return QRCode.toDataURL(qrCodeUrl); })
      .then((source) => { if (!cancelled && source) setQr(source); })
      .catch(() => { if (!cancelled) setQrFailed(true); });
    return () => { cancelled = true; };
  }, [loginOpen, login?.qrCodeUrl]);

  async function act(action: NonNullable<typeof busy>) {
    if (busy) return;
    setBusy(action); setError('');
    try {
      // Prevent an in-flight poll from replacing a just-created login receipt.
      await queryClient.cancelQueries({ queryKey: configurationKey });
      if (action === 'login') {
        const receipt = await api.startWechatLogin();
        await queryClient.cancelQueries({ queryKey: configurationKey });
        queryClient.setQueryData(configurationKey, (current: typeof query.data) => current?.wechat ? { ...current, wechat: { ...current.wechat, login: receipt } } : current);
      } else {
        const saved = action === 'cancel' ? await api.cancelWechatLogin()
          : action === 'disconnect' ? await api.disconnectWechat()
          : await api.updateChatChannel('wechat', { wechat: { allowedUserId: userId.trim() } });
        await queryClient.cancelQueries({ queryKey: configurationKey });
        queryClient.setQueryData(configurationKey, saved);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : action === 'login' ? '无法开始微信扫码登录。' : action === 'cancel' ? '无法取消扫码，请重试。' : action === 'disconnect' ? '无法断开微信连接。' : '无法保存连接配置。');
    } finally {
      setBusy(null);
      void queryClient.invalidateQueries({ queryKey: configurationKey });
    }
  }

  if (query.isLoading) return <p className="p-4 text-sm" role="status">正在加载连接配置...</p>;
  if (!connection) return <div className="p-4"><p role="alert" className="text-sm text-danger">无法加载连接配置。</p><Button variant="secondary" onClick={() => void query.refetch()}>重试</Button></div>;
  return <section className="w-full max-w-[840px] space-y-4 p-4 sm:p-6" aria-labelledby="wechat-heading">
    <h2 id="wechat-heading" className="text-sm font-medium">微信连接</h2>
    <p className="text-[13px] text-muted-foreground">使用微信扫码登录，在微信私聊中与 Chat 文字对话。仅扫码用户本人可以向 Chat 发送消息。</p>
    <StatusBadge status={connection.status === 'connecting' ? 'starting' : connection.status} label={WECHAT_STATUS_LABELS[connection.status]} />
    {query.isError ? <p role="alert" className="text-sm text-danger">无法加载连接配置。</p> : null}
    {connection.lastError || error ? <p role="alert" className="text-sm text-danger">{error || connection.lastError}</p> : null}
    {loginOpen && login ? <div className="space-y-3">
      {qr ? <img src={qr} alt="微信登录二维码" className="size-48 rounded border border-border bg-white object-contain p-2" /> : null}
      {qrFailed ? <p role="alert" className="text-sm text-danger">无法显示二维码，请重新扫码。</p> : null}
      <p role="status" aria-live="polite" className="text-sm">{WECHAT_LOGIN_STATUS_LABELS[login.status]}</p>
      <Button type="button" variant="ghost" disabled={Boolean(busy)} onClick={() => void act('cancel')}>取消扫码</Button>
    </div> : <div className="space-y-3">
      {login?.status === 'expired' || login?.status === 'error' ? <p role="alert" className="text-sm text-danger">{login.error ?? WECHAT_LOGIN_STATUS_LABELS[login.status]}</p> : null}
      <div className="flex flex-wrap gap-3">
        <Button type="button" disabled={Boolean(busy)} onClick={() => void act('login')}>{busy === 'login' ? <LoaderCircle className="motion-safe:animate-spin" aria-hidden="true" /> : <LogIn aria-hidden="true" />}{connection.hasToken ? '重新扫码登录' : '扫码登录'}</Button>
        {connection.status !== 'disconnected' ? <Button type="button" variant="ghost" disabled={Boolean(busy)} onClick={() => void act('disconnect')}><Unplug aria-hidden="true" />断开微信连接</Button> : null}
      </div>
    </div>}
    <Field label="允许使用的用户 ID" htmlFor="wechat-user-id" hint="扫码登录时自动绑定扫码用户；仅该用户的私聊消息会被接收。"><Input id="wechat-user-id" value={userId} autoComplete="off" onChange={(event) => setUserId(event.target.value)} /></Field>
    {userId.trim() !== connection.allowedUserId ? <Button type="button" size="compact" disabled={Boolean(busy) || !userId.trim()} onClick={() => void act('save')}>保存</Button> : null}
  </section>;
}
