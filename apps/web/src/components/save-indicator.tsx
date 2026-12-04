import { Check, CloudOff, LoaderCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

type SaveState = 'saved' | 'saving' | 'unsaved';

function SaveIndicator({ state }: { state: SaveState }) {
  const config = {
    saved: { label: '已保存', icon: Check },
    saving: { label: '保存中', icon: LoaderCircle },
    unsaved: { label: '有未保存的更改', icon: CloudOff },
  }[state];
  const Icon = config.icon;

  return (
    <span className={cn('inline-flex items-center gap-1.5 text-[13px] text-muted-foreground')}>
      <Icon className={cn('size-3.5', state === 'saving' && 'motion-safe:animate-spin')} aria-hidden="true" />
      {config.label}
    </span>
  );
}

export { SaveIndicator };
