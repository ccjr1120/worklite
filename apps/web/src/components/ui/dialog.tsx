import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent as SdkDialogContent,
  DialogDescription as SdkDialogDescription,
  DialogTitle as SdkDialogTitle,
} from '@ui-sdk/react/dialog';
import { X } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { focusRing, subtleHover } from '@/components/ui/interaction';

type PartClassName<T> = Omit<T, 'className' | 'children'> & { className?: string; children?: ReactNode };

// The backdrop and content portal to the top layer; the content centres itself and rises in.
function DialogContent({ className, children, hideClose = false, ...props }: PartClassName<ComponentProps<typeof SdkDialogContent>> & { hideClose?: boolean }) {
  return (
    <>
      <DialogBackdrop className="wl-popup-fade fixed inset-0 bg-overlay" />
      <SdkDialogContent
        className={cn(
          'wl-popup fixed inset-0 m-auto grid h-fit max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-lg gap-5 overflow-y-auto rounded-lg bg-surface-raised p-6 shadow-lg outline-none',
          className,
        )}
        {...props}
      >
        {children}
        {hideClose ? null : (
          <DialogClose className={cn('wl-press absolute right-3.5 top-3.5 inline-flex size-8 items-center justify-center rounded-full text-muted-foreground', subtleHover, focusRing)}>
            <X className="size-4" />
            <span className="sr-only">关闭</span>
          </DialogClose>
        )}
      </SdkDialogContent>
    </>
  );
}

function DialogHeader({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('flex flex-col gap-1.5 pr-8 text-left', className)} {...props} />;
}

function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)} {...props} />;
}

function DialogTitle({ className, ...props }: PartClassName<ComponentProps<typeof SdkDialogTitle>>) {
  return <SdkDialogTitle className={cn('text-lg font-semibold tracking-[-0.4px]', className)} {...props} />;
}

function DialogDescription({ className, ...props }: PartClassName<ComponentProps<typeof SdkDialogDescription>>) {
  return <SdkDialogDescription className={cn('text-[13px] leading-5 text-muted-foreground', className)} {...props} />;
}

export {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
};
