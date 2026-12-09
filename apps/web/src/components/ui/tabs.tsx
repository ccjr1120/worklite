import {
  Tabs as SdkTabs,
  TabsList as SdkTabsList,
  TabsPanel,
  TabsTab,
} from '@ui-sdk/react/tabs';
import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { focusRingInset } from '@/components/ui/interaction';

type TabsVariant = 'underline' | 'segmented';
type PartClassName<T> = Omit<T, 'className' | 'children'> & { className?: string; children?: ReactNode };

function Tabs({ className, onValueChange, ...props }: PartClassName<Omit<ComponentProps<typeof SdkTabs>, 'onValueChange'>> & { onValueChange?: (value: string) => void }) {
  return (
    <SdkTabs
      className={cn('flex flex-col gap-5', className)}
      onValueChange={(value) => { if (value != null) onValueChange?.(value); }}
      {...props}
    />
  );
}

// Measures the selected trigger and glides one shared indicator to it, so selection
// moves instead of jumping. Works for tabs and plain role="radio" buttons.
function useSlidingIndicator<T extends HTMLElement>(selected: string, attributes: string[]) {
  const listRef = useRef<T>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => {
      const active = list.querySelector<HTMLElement>(selected);
      setIndicator(active ? { left: active.offsetLeft, width: active.offsetWidth } : null);
    };
    measure();
    const mutation = new MutationObserver(measure);
    mutation.observe(list, { attributes: true, subtree: true, attributeFilter: attributes });
    const resize = new ResizeObserver(measure);
    resize.observe(list);
    return () => { mutation.disconnect(); resize.disconnect(); };
  }, [selected, attributes]);

  return { listRef, indicator };
}

const TAB_ATTRIBUTES = ['aria-selected', 'data-active'];
const RADIO_ATTRIBUTES = ['aria-checked'];

const listClasses: Record<TabsVariant, string> = {
  underline: 'relative flex h-11 min-w-0 items-end gap-1 overflow-x-auto border-b border-border [scrollbar-width:none]',
  segmented: 'relative inline-flex h-9 items-center gap-0.5 rounded-md bg-surface-subtle p-1',
};

const triggerClasses: Record<TabsVariant, string> = {
  underline: 'relative z-[1] inline-flex h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap px-3 text-[13px] font-medium text-muted-foreground transition-colors duration-[140ms] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 aria-selected:text-foreground aria-[current=page]:text-foreground [&_svg]:size-4 [&_svg]:shrink-0',
  segmented: 'relative z-[1] inline-flex h-7 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm px-3 text-[13px] font-medium text-muted-foreground transition-colors duration-[140ms] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 aria-selected:text-foreground aria-[current=page]:text-foreground [&_svg]:size-4 [&_svg]:shrink-0',
};

function TabsIndicator({ variant, indicator }: { variant: TabsVariant; indicator: { left: number; width: number } | null }) {
  if (!indicator) return null;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'pointer-events-none absolute transition-[left,width] duration-[260ms] ease-[var(--ease-out)]',
        variant === 'underline' ? 'bottom-0 h-0.5 rounded-full bg-brand' : 'top-1 bottom-1 rounded-sm bg-surface shadow-xs',
      )}
      style={{ left: indicator.left, width: indicator.width }}
    />
  );
}

function TabsList({ className, variant = 'underline', children, ...props }: PartClassName<ComponentProps<typeof SdkTabsList>> & { variant?: TabsVariant }) {
  const { listRef, indicator } = useSlidingIndicator<HTMLDivElement>('[role="tab"][aria-selected="true"]', TAB_ATTRIBUTES);
  return (
    <SdkTabsList ref={listRef} data-variant={variant} className={cn('group/tabs', listClasses[variant], className)} {...props}>
      {children}
      <TabsIndicator variant={variant} indicator={indicator} />
    </SdkTabsList>
  );
}

function TabsTrigger({ className, variant = 'underline', ...props }: PartClassName<ComponentProps<typeof TabsTab>> & { variant?: TabsVariant }) {
  return <TabsTab className={cn(triggerClasses[variant], focusRingInset, className)} {...props} />;
}

function TabsContent({ className, ...props }: PartClassName<ComponentProps<typeof TabsPanel>>) {
  return <TabsPanel className={cn('wl-fade outline-none', className)} {...props} />;
}

// A segmented radio group: role="radio" children with aria-checked; the selected pill slides.
function SegmentedRadioGroup({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  const { listRef, indicator } = useSlidingIndicator<HTMLDivElement>('[role="radio"][aria-checked="true"]', RADIO_ATTRIBUTES);
  return (
    <div ref={listRef} role="radiogroup" aria-label={label} className={cn('relative inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-md bg-surface-subtle p-1 [scrollbar-width:none]', className)}>
      {children}
      <TabsIndicator variant="segmented" indicator={indicator} />
    </div>
  );
}

export { SegmentedRadioGroup, Tabs, TabsContent, TabsList, TabsTrigger };
