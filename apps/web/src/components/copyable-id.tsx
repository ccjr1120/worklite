import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

function CopyableId({ value, className }: { value: string; className?: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn('h-auto max-w-full gap-1 px-1 font-mono text-xs text-muted-foreground', className)}
            onClick={copy}
            aria-label={`复制 ${value}`}
          />
        )}
      >
        <span className="truncate">{value}</span>
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
      </TooltipTrigger>
      <TooltipContent>{copied ? '已复制' : '复制标识符'}</TooltipContent>
    </Tooltip>
  );
}

export { CopyableId };
