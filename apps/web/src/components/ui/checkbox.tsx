import { Checkbox as SdkCheckbox, CheckboxIndicator } from '@ui-sdk/react/checkbox';
import { Check } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
import { focusRing, surfaceInteraction } from '@/components/ui/interaction';

function Checkbox({ className, ...props }: Omit<ComponentProps<typeof SdkCheckbox>, 'className'> & { className?: string }) {
  return (
    <SdkCheckbox
      className={cn(
        'wl-press peer inline-flex size-[18px] shrink-0 items-center justify-center rounded-sm border border-input bg-surface hover:border-foreground/40 disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:opacity-60 disabled:hover:border-input data-[checked]:border-brand data-[checked]:bg-brand data-[checked]:text-brand-foreground data-[checked]:hover:bg-brand-hover disabled:data-[checked]:hover:bg-brand',
        surfaceInteraction,
        focusRing,
        className,
      )}
      {...props}
    >
      <CheckboxIndicator className="wl-check-pop flex items-center justify-center text-current">
        <Check className="size-3.5" strokeWidth={3} />
      </CheckboxIndicator>
    </SdkCheckbox>
  );
}

export { Checkbox };
