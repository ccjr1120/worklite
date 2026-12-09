import { cva, type VariantProps } from 'class-variance-authority';
import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

// Badges are pastel pills and never wrap: a long label truncates inside the pill.
const badgeVariants = cva(
  'inline-flex h-6 min-w-0 max-w-full shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-xs font-medium transition-[background-color,color] duration-[200ms] ease-[var(--ease-out)] [&>span]:truncate [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        neutral: 'bg-surface-subtle text-body',
        brand: 'bg-brand text-brand-foreground',
        success: 'bg-success-subtle text-success',
        warning: 'bg-warning-subtle text-warning',
        danger: 'bg-danger-subtle text-danger',
        info: 'bg-info-subtle text-info',
      },
    },
    defaultVariants: {
      variant: 'neutral',
    },
  },
);

type BadgeProps = HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>;

function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge };
