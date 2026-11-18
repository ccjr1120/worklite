import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

export function ProviderNavigation({ className }: { className?: string }) {
  const { t } = useTranslation('settings');
  const links = [
    { to: '/model-providers', label: t('providers.title') },
    { to: '/model-providers/codex', label: t('providers.codexPool.title') },
    { to: '/model-providers/antigravity', label: t('providers.antigravity.title') },
  ] as const;

  return (
    <nav aria-label={t('providers.title')} className={cn('flex flex-wrap gap-x-4 gap-y-1 border-b border-border', className)}>
      {links.map(({ to, label }) => (
        <Link key={to} to={to} activeOptions={{ exact: true, includeSearch: false }} activeProps={{ 'aria-current': 'page' }}
          className="border-b-2 border-transparent px-1 py-2 text-sm text-muted-foreground hover:text-foreground aria-[current=page]:border-brand aria-[current=page]:font-medium aria-[current=page]:text-foreground">
          {label}
        </Link>
      ))}
    </nav>
  );
}
