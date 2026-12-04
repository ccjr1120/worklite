import { createFileRoute } from '@tanstack/react-router';
import { LoaderCircle, Monitor, Moon, Sun } from 'lucide-react';
import { useState } from 'react';
import { useTheme } from '@/components/theme-provider';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';
import { PageHeading } from '@/components/page-heading';
import { cn } from '@/lib/utils';
import type { Appearance } from '@/lib/theme';

export const Route = createFileRoute('/settings/appearance')({
  component: AppearanceSettingsPage,
});

function AppearanceSettingsPage() {
  const { appearance, setAppearance } = useTheme();
  const [saveError, setSaveError] = useState('');
  const [pendingTheme, setPendingTheme] = useState<Appearance | null>(null);

  // Theme applies optimistically. A rejected write restores the previous value.
  async function selectTheme(next: Appearance) {
    if (next === appearance || pendingTheme !== null) return;
    const previous = appearance;
    setSaveError('');
    setPendingTheme(next);
    try {
      await setAppearance(next);
    } catch {
      setSaveError('无法保存该偏好设置。');
      await setAppearance(previous).catch(() => undefined);
    } finally {
      setPendingTheme(null);
    }
  }

  const themeOptions: { value: Appearance; label: string; description: string; icon: typeof Sun }[] = [
    { value: 'system', label: '跟随系统', description: '跟随操作系统设置。', icon: Monitor },
    { value: 'light', label: '浅色', description: '清晰、开阔的表面。', icon: Sun },
    { value: 'dark', label: '深色', description: '专注的蓝灰色表面。', icon: Moon },
  ];

  return (
    <div className="mx-auto w-full max-w-[840px] px-4 py-6 md:px-6 md:py-8">
      <WorkspaceChrome crumbs={[{ label: '设置' }, { label: '外观' }]} />
      <PageHeading title="外观" />

      <h2 className="mt-8 text-base font-semibold">主题</h2>
      <RadioGroup className="mt-3 gap-3" value={appearance} onValueChange={(value) => void selectTheme(value as Appearance)}>
        {themeOptions.map((option) => {
          const Icon = option.icon;
          const selected = appearance === option.value;
          const pending = pendingTheme === option.value;
          return (
            <label
              key={option.value}
              htmlFor={`appearance-${option.value}`}
              className={cn(
                'wl-press flex cursor-pointer items-start gap-3 rounded-xl border p-4 shadow-xs transition-[border-color,background-color,box-shadow] duration-[200ms] ease-[var(--ease-out)] hover:shadow-sm',
                selected ? 'border-brand bg-brand-subtle' : 'border-border bg-surface hover:border-foreground/15',
              )}
            >
              <RadioGroupItem id={`appearance-${option.value}`} value={option.value} className="mt-0.5" />
              <Icon className="mt-0.5 size-4" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-sm font-medium">
                  {option.label}
                  {pending ? <LoaderCircle className="size-3.5 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" /> : null}
                </span>
                <span className="block text-[13px] text-muted-foreground">{option.description}</span>
              </span>
            </label>
          );
        })}
      </RadioGroup>

      {saveError ? <p className="mt-4 text-[13px] text-danger" role="alert">{saveError}</p> : null}
    </div>
  );
}
