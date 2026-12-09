import { Button as SdkButton } from '@ui-sdk/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
import { focusRing } from '@/components/ui/interaction';

// DESIGN.md: buttons are pills. Primary is ink, secondary is white with a ring shadow.
const buttonVariants = cva(
  `wl-press inline-flex shrink-0 cursor-pointer select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-full text-sm font-medium aria-disabled:opacity-50 disabled:cursor-not-allowed disabled:opacity-50 data-[pending]:cursor-progress data-[pending]:opacity-70 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 ${focusRing}`,
  {
    variants: {
      variant: {
        primary: 'bg-brand text-brand-foreground hover:bg-brand-hover active:bg-brand-active disabled:hover:bg-brand',
        secondary: 'bg-surface text-foreground shadow-xs hover:bg-surface-subtle active:bg-border disabled:hover:bg-surface',
        ghost: 'text-body hover:bg-surface-subtle hover:text-foreground active:bg-border disabled:hover:bg-transparent',
        destructive: 'bg-danger text-danger-foreground hover:bg-danger/90 active:bg-danger/80 disabled:hover:bg-danger',
        link: 'h-auto rounded-sm px-0 text-foreground underline-offset-4 hover:underline disabled:hover:no-underline',
      },
      size: {
        default: 'h-10 min-w-10 px-4',
        compact: 'h-8 min-w-8 px-3 text-[13px]',
        sm: 'h-7 min-w-7 px-2.5 text-[13px]',
        icon: 'size-10',
        'icon-compact': 'size-8',
      },
    },
    defaultVariants: {
      variant: 'primary',
      size: 'default',
    },
  },
);

type ButtonProps = Omit<ComponentProps<typeof SdkButton>, 'className'> &
  VariantProps<typeof buttonVariants> & {
    className?: string;
  };

// Pass `render={<Link … />}` to render another element with button styling and behaviour.
function Button({ className, variant, size, title, ...props }: ButtonProps) {
  const accessibleLabel = props['aria-label'];
  const resolvedTitle = title ?? (
    (size === 'icon' || size === 'icon-compact') && typeof accessibleLabel === 'string'
      ? accessibleLabel
      : undefined
  );

  return <SdkButton className={cn(buttonVariants({ variant, size, className }))} title={resolvedTitle} {...props} />;
}

export { Button };
