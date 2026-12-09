import { Switch as SdkSwitch, SwitchThumb } from '@ui-sdk/react/switch';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
import { focusRing, surfaceInteraction } from '@/components/ui/interaction';

function Switch({ className, ...props }: Omit<ComponentProps<typeof SdkSwitch>, 'className'> & { className?: string }) {
  return (
    <SdkSwitch
      className={cn(
        'peer inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full bg-border p-0.5 hover:bg-foreground/20 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-border data-[checked]:bg-brand data-[checked]:hover:bg-brand-hover disabled:data-[checked]:hover:bg-brand',
        surfaceInteraction,
        focusRing,
        className,
      )}
      {...props}
    >
      <SwitchThumb className="pointer-events-none block size-[18px] rounded-full bg-white shadow-sm transition-transform duration-[260ms] ease-[var(--ease-spring)] data-[checked]:translate-x-4 data-[checked]:bg-brand-foreground dark:data-[unchecked]:bg-foreground" />
    </SdkSwitch>
  );
}

export { Switch };
