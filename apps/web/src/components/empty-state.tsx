import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Inbox } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

type EmptyStateProps = {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  icon?: LucideIcon;
  className?: string;
  children?: ReactNode;
};

function EmptyState({ title, description, actionLabel, onAction, icon: Icon = Inbox, className, children }: EmptyStateProps) {
  return (
    <div className={cn('flex flex-col items-center gap-2 rounded-xl border border-border bg-surface px-6 py-10 text-center', className)}>
      <span className="relative mb-2 inline-flex" aria-hidden="true">
        <img src="/illustrations/empty-tray.webp" alt="" loading="lazy" className="wl-illustration h-16 w-24 object-contain" />
        <span className="absolute -bottom-1.5 -right-1.5 grid size-7 place-items-center rounded-full border border-border bg-surface-raised text-brand-text shadow-xs">
          <Icon className="size-3.5" />
        </span>
      </span>
      <h2 className="text-sm font-medium">{title}</h2>
      <p className="max-w-md text-[13px] leading-5 text-muted-foreground">{description}</p>
      {actionLabel && onAction ? (
        <Button className="mt-1" onClick={onAction}>{actionLabel}</Button>
      ) : null}
      {children}
    </div>
  );
}

export { EmptyState };
