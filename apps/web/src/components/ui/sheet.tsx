import {
  Dialog as Sheet,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from '@ui-sdk/react/dialog';
import { X } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { focusRing, subtleHover } from '@/components/ui/interaction';

type SheetSide = 'right' | 'left' | 'bottom';

// A modal dialog pinned to one edge that slides in from it.
function SheetContent({
  className,
  children,
  side = 'right',
  closeButton = true,
  ...props
}: Omit<ComponentProps<typeof DialogContent>, 'className' | 'children'> & { className?: string; children?: ReactNode; side?: SheetSide; closeButton?: boolean }) {
  return (
    <>
      <DialogBackdrop className="wl-popup-fade fixed inset-0 bg-overlay" />
      <DialogContent
        data-edge={side}
        className={cn(
          'wl-popup-edge fixed flex flex-col bg-surface-raised shadow-lg outline-none',
          side === 'right' && 'inset-y-0 right-0 h-full w-full sm:max-w-md',
          side === 'left' && 'inset-y-0 left-0 h-full w-full border-r border-border sm:max-w-[240px]',
          side === 'bottom' && 'inset-x-0 bottom-0 h-[70vh] rounded-t-lg',
          className,
        )}
        {...props}
      >
        {children}
        {closeButton ? <DialogClose className={cn('wl-press absolute right-3 top-3 inline-flex size-8 items-center justify-center rounded-full text-muted-foreground', subtleHover, focusRing)}>
          <X className="size-4" />
          <span className="sr-only">关闭</span>
        </DialogClose> : null}
      </DialogContent>
    </>
  );
}

function SheetHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('flex flex-col gap-1.5 p-5 pr-12', className)} {...props} />;
}

function SheetTitle({ className, ...props }: Omit<ComponentProps<typeof DialogTitle>, 'className'> & { className?: string }) {
  return <DialogTitle className={cn('text-base font-semibold', className)} {...props} />;
}

export { Sheet, SheetContent, SheetHeader, SheetTitle };
