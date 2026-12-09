import {
  Select as SdkSelect,
  SelectContent as SdkSelectContent,
  SelectItem as SdkSelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectTrigger as SdkSelectTrigger,
  SelectValue as SdkSelectValue,
  type ListItem,
} from '@ui-sdk/react/select';
import { Check, ChevronDown } from 'lucide-react';
import { Children, isValidElement, type ComponentProps, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { controlInteraction, focusRing, surfaceInteraction } from '@/components/ui/interaction';
import { useFieldDescription } from '@/components/ui/field';

type PartClassName<T> = Omit<T, 'className' | 'children'> & { className?: string; children?: ReactNode };

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return '';
}

// The trigger shows the chosen item's label while the list is closed, so the root needs the
// item data up front. It is read from the <SelectItem> elements declared inside <SelectContent>.
function collectItems(node: ReactNode, items: ListItem[]) {
  Children.forEach(node, (child) => {
    if (!isValidElement<{ children?: ReactNode; value?: string; disabled?: boolean }>(child)) return;
    if (child.type === SelectItem) {
      items.push({ value: child.props.value ?? '', label: textOf(child.props.children), disabled: child.props.disabled });
      return;
    }
    collectItems(child.props.children, items);
  });
}

type SelectProps = {
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  required?: boolean;
  name?: string;
  children?: ReactNode;
};

function Select({ onValueChange, onOpenChange, children, ...props }: SelectProps) {
  const items: ListItem[] = [];
  collectItems(children, items);
  return (
    <SdkSelect
      items={items}
      onValueChange={(next) => { if (next != null) onValueChange?.(next); }}
      onOpenChange={(next) => onOpenChange?.(next)}
      {...props}
    >
      {children}
    </SdkSelect>
  );
}

function SelectValue(props: ComponentProps<typeof SdkSelectValue>) {
  return <SdkSelectValue {...props} />;
}

// The value span truncates on one line; the chevron never shrinks, so long values
// end in an ellipsis instead of wrapping or running under the icon.
function SelectTrigger({ className, children, 'aria-describedby': describedBy, ...props }: PartClassName<ComponentProps<typeof SdkSelectTrigger>>) {
  const fieldDescription = useFieldDescription(describedBy);
  return (
    <SdkSelectTrigger
      aria-describedby={fieldDescription}
      className={cn(
        'group flex h-10 w-full min-w-0 items-center justify-between gap-2 whitespace-nowrap rounded-sm border border-input bg-surface px-3 text-left text-sm data-[placeholder]:text-muted-foreground disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-muted-foreground disabled:opacity-70 [&>span]:min-w-0 [&>span]:truncate',
        controlInteraction,
        focusRing,
        className,
      )}
      {...props}
    >
      {children}
      <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform duration-200 ease-[var(--ease-out)] group-data-[open]:rotate-180" />
    </SdkSelectTrigger>
  );
}

// The list opens below its trigger at the trigger's width; long options truncate.
function SelectContent({ className, children, ...props }: PartClassName<ComponentProps<typeof SdkSelectContent>>) {
  return (
    <SdkSelectContent
      side="bottom"
      align="start"
      sideOffset={6}
      collisionPadding={12}
      className={cn(
        'wl-popup z-50 max-h-[min(20rem,var(--available-height))] w-[var(--anchor-width)] overflow-y-auto rounded-md bg-surface-raised p-1 text-foreground shadow-md outline-none',
        className,
      )}
      {...props}
    >
      {children}
    </SdkSelectContent>
  );
}

function SelectItem({ className, children, ...props }: PartClassName<ComponentProps<typeof SdkSelectItem<string>>>) {
  return (
    <SdkSelectItem
      className={cn(
        'relative flex h-9 w-full min-w-0 cursor-pointer select-none items-center rounded-sm pl-8 pr-2.5 text-sm outline-none data-[highlighted]:bg-surface-subtle data-[selected]:font-medium data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
        surfaceInteraction,
        className,
      )}
      title={typeof children === 'string' ? children : undefined}
      {...props}
    >
      <span className="absolute left-2.5 flex size-4 items-center justify-center text-foreground">
        <SelectItemIndicator>
          <Check className="wl-check-pop size-4" />
        </SelectItemIndicator>
      </span>
      <SelectItemText className="min-w-0 truncate">{children as ReactNode}</SelectItemText>
    </SdkSelectItem>
  );
}

export { Select, SelectContent, SelectItem, SelectTrigger, SelectValue };
