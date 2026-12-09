import {
  Tooltip as SdkTooltip,
  TooltipContent as SdkTooltipContent,
  TooltipTrigger as SdkTooltipTrigger,
} from '@ui-sdk/react/tooltip';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

function Tooltip({ delay = 250, ...props }: ComponentProps<typeof SdkTooltip>) {
  return <SdkTooltip delay={delay} {...props} />;
}

// Pass `render={<Button … />}` to attach the tooltip to another element.
const TooltipTrigger = SdkTooltipTrigger;

// Tooltips use an inverted surface so they read as transient hints rather than panels.
function TooltipContent({ className, sideOffset = 6, ...props }: Omit<ComponentProps<typeof SdkTooltipContent>, 'className'> & { className?: string }) {
  return (
    <SdkTooltipContent
      sideOffset={sideOffset}
      className={cn(
        'wl-popup z-50 max-w-xs overflow-hidden rounded-sm bg-foreground px-2.5 py-1.5 text-xs font-medium text-background shadow-md',
        className,
      )}
      {...props}
    />
  );
}

export { Tooltip, TooltipTrigger, TooltipContent };
