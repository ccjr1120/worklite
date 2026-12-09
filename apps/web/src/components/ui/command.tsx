import {
  Command,
  CommandEmpty as SdkCommandEmpty,
  CommandGroup as SdkCommandGroup,
  CommandGroupLabel,
  CommandInput as SdkCommandInput,
  CommandItem as SdkCommandItem,
  CommandList as SdkCommandList,
  CommandSeparator as SdkCommandSeparator,
} from '@ui-sdk/react/command';
import { Search } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { surfaceInteraction } from '@/components/ui/interaction';

type PartClassName<T> = Omit<T, 'className' | 'children'> & { className?: string; children?: ReactNode };

function CommandDialog({ children, ...props }: ComponentProps<typeof Dialog> & { children: ReactNode }) {
  return (
    <Dialog {...props}>
      <DialogContent hideClose className="max-w-xl gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">命令菜单</DialogTitle>
        <Command className="flex h-full w-full flex-col overflow-hidden rounded-lg bg-surface-raised text-foreground">
          {children}
        </Command>
      </DialogContent>
    </Dialog>
  );
}

function CommandInput({ className, ...props }: PartClassName<ComponentProps<typeof SdkCommandInput>>) {
  return (
    <div className="flex items-center border-b border-border px-3 transition-colors duration-[120ms] focus-within:border-foreground">
      <Search className="mr-2 size-4 shrink-0 text-muted-foreground" />
      <SdkCommandInput
        className={cn(
          'flex h-12 w-full min-w-0 truncate bg-transparent py-3 text-[15px] outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
        {...props}
      />
    </div>
  );
}

function CommandList({ className, ...props }: PartClassName<ComponentProps<typeof SdkCommandList>>) {
  return <SdkCommandList className={cn('max-h-[min(24rem,60vh)] scroll-py-1 overflow-y-auto overflow-x-hidden p-1.5', className)} {...props} />;
}

function CommandEmpty({ className, ...props }: PartClassName<ComponentProps<typeof SdkCommandEmpty>>) {
  return <SdkCommandEmpty className={cn('py-6 text-center text-sm text-muted-foreground', className)} {...props} />;
}

function CommandGroup({ className, heading, children, ...props }: PartClassName<ComponentProps<typeof SdkCommandGroup>> & { heading?: ReactNode }) {
  return (
    <SdkCommandGroup className={cn('overflow-hidden p-1 text-foreground', className)} {...props}>
      {heading ? <CommandGroupLabel className="px-2 py-1.5 text-xs font-medium text-muted-foreground">{heading}</CommandGroupLabel> : null}
      {children}
    </SdkCommandGroup>
  );
}

// `label` is what typing in the input matches against.
function CommandItem({ className, ...props }: PartClassName<ComponentProps<typeof SdkCommandItem>>) {
  return (
    <SdkCommandItem
      className={cn(
        'relative flex min-h-9 min-w-0 cursor-pointer select-none items-center gap-2.5 rounded-sm px-2.5 py-1.5 text-sm outline-none data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 data-[highlighted]:bg-surface-subtle data-[highlighted]:text-foreground [&_svg]:shrink-0',
        surfaceInteraction,
        className,
      )}
      {...props}
    />
  );
}

function CommandSeparator({ className, ...props }: PartClassName<ComponentProps<typeof SdkCommandSeparator>>) {
  return <SdkCommandSeparator className={cn('-mx-1 my-1 h-px bg-border', className)} {...props} />;
}

export {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
};
