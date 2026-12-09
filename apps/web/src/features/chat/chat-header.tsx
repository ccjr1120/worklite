import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** The 48px bar above a chat page: leading controls, title, trailing controls. */
export function ChatHeader({ leading, title, trailing, center = false }: { leading?: ReactNode; title: ReactNode; trailing?: ReactNode; center?: boolean }) {
  return <header className="flex h-12 shrink-0 items-center gap-1 border-b border-border bg-surface px-2">
    <div className={cn('flex items-center gap-1', center && 'min-w-[4.5rem] flex-1 basis-0')}>{leading}</div>
    <h1 className={cn('truncate px-1 text-[15px] font-medium', center ? 'max-w-[60%] text-center' : 'min-w-0 flex-1')}>{title}</h1>
    <div className={cn('flex items-center justify-end gap-1', center && 'min-w-[4.5rem] flex-1 basis-0')}>{trailing}</div>
  </header>;
}
