import type { ReactNode } from 'react';
import { Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { commandShortcutLabel } from '@/lib/platform';

type ContextBarProps = {
  navigation?: ReactNode;
  breadcrumbs: ReactNode;
  primaryAction?: ReactNode;
  status?: ReactNode;
  onOpenCommand: () => void;
};

// A sticky 64px header on the canvas, blurred slightly over scrolling content.
function ContextBar({
  navigation,
  breadcrumbs,
  primaryAction,
  status,
  onOpenCommand,
}: ContextBarProps) {
  return (
    <header className="sticky top-0 z-20 flex h-16 shrink-0 items-center gap-3 border-b border-border bg-surface/90 px-3 backdrop-blur md:px-8">
      {navigation}
      <div className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground">{breadcrumbs}</div>
      <div className="flex min-w-0 items-center gap-2">
        {status}
        <Button
          variant="ghost"
          size="icon-compact"
          onClick={onOpenCommand}
          aria-label="打开命令菜单"
          className="sm:hidden"
        >
          <Search className="size-4" />
        </Button>
        <button
          type="button"
          onClick={onOpenCommand}
          aria-label="打开命令菜单"
          className="wl-press hidden h-8 w-56 items-center gap-2 rounded-full bg-surface pl-3 pr-1.5 text-[13px] text-muted-foreground shadow-xs hover:bg-surface-subtle hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 lg:inline-flex"
        >
          <Search className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-left">搜索</span>
          <Kbd className="shrink-0">{commandShortcutLabel()}</Kbd>
        </button>
        <Button variant="ghost" size="icon-compact" onClick={onOpenCommand} aria-label="打开命令菜单" className="hidden sm:inline-flex lg:hidden">
          <Search className="size-4" />
        </Button>
        {primaryAction}
      </div>
    </header>
  );
}

export { ContextBar };
