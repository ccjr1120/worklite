import { useQuery } from '@tanstack/react-query';
import { LogIn } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '@/api/client';
import { Button } from '@/components/ui/button';

type LoginState =
  | { status: 'idle' | 'starting' | 'failed' | 'expired' }
  | { status: 'pending'; sessionId: string; authorizationUrl: string };

export function AntigravityLogin() {
  const { t } = useTranslation('settings', { keyPrefix: 'providers.antigravity' });
  const [login, setLogin] = useState<LoginState>({ status: 'idle' });
  const [error, setError] = useState('');
  const { data, isError, refetch } = useQuery({
    queryKey: ['antigravity-auth'],
    queryFn: api.antigravityAuthStatus,
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => query.state.data?.status === 'disconnected' ? 5_000 : false,
    retry: false,
  });
  const accountStatus = isError ? 'statusUnavailable' : data?.status ?? 'checking';

  useEffect(() => {
    if (login.status !== 'pending') return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      try {
        const { status } = await api.antigravityLoginStatus(login.sessionId);
        if (cancelled) return;
        if (status === 'connected') {
          await refetch();
          if (!cancelled) setLogin({ status: 'idle' });
        } else if (status === 'pending') {
          timer = window.setTimeout(poll, 1_500);
        } else {
          setLogin({ status });
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : t('failed'));
        setLogin({ status: 'failed' });
      }
    };
    timer = window.setTimeout(poll, 1_500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [login, refetch, t]);

  async function start() {
    setError('');
    setLogin({ status: 'starting' });
    const popup = window.open('about:blank', '_blank', 'popup,width=520,height=720');
    if (popup) popup.opener = null;
    try {
      const { authorizationUrl, sessionId } = await api.startAntigravityLogin();
      if (popup && !popup.closed) popup.location.replace(authorizationUrl);
      setLogin({ status: 'pending', sessionId, authorizationUrl });
    } catch (err) {
      popup?.close();
      setError(err instanceof Error ? err.message : t('failed'));
      setLogin({ status: 'failed' });
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {login.status === 'pending' ? (
        <a href={login.authorizationUrl} target="_blank" rel="noopener noreferrer" className="text-sm text-primary underline">
          {t('openGoogle')}
        </a>
      ) : (
        <Button type="button" variant="secondary" size="compact" onClick={() => void start()} disabled={login.status === 'starting'}>
          <LogIn className="size-4" />
          {t('signIn')}
        </Button>
      )}
      <span className="text-sm text-muted-foreground" role="status">
        {login.status === 'idle' ? t(accountStatus) : error || t(login.status)}
      </span>
    </div>
  );
}
