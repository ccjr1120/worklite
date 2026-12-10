import { cn } from '@/lib/utils';

export const slashListId = 'slash-menu';
export const slashOptionId = (key: string) => `slash-${key}`;

export type SlashItem = { key: string; label: string; detail?: string };

/** The command menu (or the `/resume` group list) above the input. Keys are handled by the input; the options only add click selection. */
export function SlashMenu({ label, items, active, onPick }: { label: string; items: SlashItem[]; active: number; onPick: (key: string) => void }) {
  return <ul id={slashListId} role="listbox" aria-label={label}
    className="absolute inset-x-0 bottom-full z-10 mb-2 max-h-72 overflow-y-auto rounded-md border border-border bg-surface-raised py-1 shadow-lg">
    {items.map((item, index) => // eslint-disable-next-line jsx-a11y/click-events-have-key-events
    <li key={item.key} id={slashOptionId(item.key)} role="option" aria-selected={index === active}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onPick(item.key)}
      className={cn('flex cursor-pointer items-baseline gap-3 px-4 py-3 text-sm active:bg-surface-subtle md:px-3 md:py-1.5', index === active ? 'bg-surface-subtle' : 'hover:bg-surface-subtle')}>
      <span className="min-w-0 truncate">{item.label}</span>
      {item.detail ? <span className="ml-auto shrink-0 text-xs text-muted-foreground">{item.detail}</span> : null}
    </li>)}
  </ul>;
}
