import { Radio, RadioGroup as SdkRadioGroup, RadioIndicator } from '@ui-sdk/react/radio';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
import { focusRing, surfaceInteraction } from '@/components/ui/interaction';

function RadioGroup({ className, ...props }: Omit<ComponentProps<typeof SdkRadioGroup>, 'className'> & { className?: string }) {
  return <SdkRadioGroup className={cn('grid gap-2', className)} {...props} />;
}

function RadioGroupItem({ className, ...props }: Omit<ComponentProps<typeof Radio>, 'className'> & { className?: string }) {
  return (
    <Radio
      className={cn(
        'wl-press inline-flex aspect-square size-[18px] items-center justify-center rounded-full border border-input bg-surface text-brand hover:border-foreground/40 disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:opacity-60 disabled:hover:border-input data-[checked]:border-brand disabled:data-[checked]:hover:border-brand',
        surfaceInteraction,
        focusRing,
        className,
      )}
      {...props}
    >
      <RadioIndicator className="wl-check-pop flex items-center justify-center">
        <span className="size-2.5 rounded-full bg-current" />
      </RadioIndicator>
    </Radio>
  );
}

export { RadioGroup, RadioGroupItem };
