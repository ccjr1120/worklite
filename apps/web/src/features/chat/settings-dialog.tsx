import type { ModelParameters } from '@worklite/contracts';
import { Brain, Radio, SlidersHorizontal } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CHAT_AGENT_ID, CHAT_TURN_NOTIFICATION_DEFAULT_SOUND } from '@worklite/contracts';
import { ApiError, api } from '@/api/client';
import { useAgentQuery, useModelProvidersQuery, useSkillsQuery } from '@/api/queries';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { focusRingInset } from '@/components/ui/interaction';
import { queryClient } from '@/lib/query-client';
import { cn } from '@/lib/utils';
import { ChannelConfiguration } from './channel-configuration';
import { Configuration } from './configuration';
import { Memories } from './memories';

export type SettingsSection = 'channels' | 'configuration' | 'memories';

const workspaceSlug = 'personal';
// Sections switch through a slim left rail; each keeps its validated `view=` deep link.
const SETTINGS_SECTIONS: { value: SettingsSection; icon: typeof SlidersHorizontal }[] = [
  { value: 'configuration', icon: SlidersHorizontal },
  { value: 'channels', icon: Radio },
  { value: 'memories', icon: Brain },
];

export function SettingsDialog({ open, section, onOpenChange, onSectionChange }: {
  open: boolean;
  section: SettingsSection;
  onOpenChange: (open: boolean) => void;
  onSectionChange: (section: SettingsSection) => void;
}) {
  const { t } = useTranslation(['assistant', 'common']);
  const agentQuery = useAgentQuery(workspaceSlug, CHAT_AGENT_ID);
  const providersQuery = useModelProvidersQuery(workspaceSlug);
  const skillsQuery = useSkillsQuery(workspaceSlug);
  const [selection, setSelection] = useState('');
  const [modelParameters, setModelParameters] = useState<ModelParameters>({});
  const [saving, setSaving] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [summarizePrompt, setSummarizePrompt] = useState('');
  const [notificationsEnabled, setNotificationsEnabled] = useState(true);
  const [notificationSound, setNotificationSound] = useState(CHAT_TURN_NOTIFICATION_DEFAULT_SOUND);
  const [skillIds, setSkillIds] = useState<string[]>([]);
  const [error, setError] = useState('');

  function reset() {
    const agent = agentQuery.data;
    if (!agent) return;
    setSelection(agent.providerId && agent.model ? `${agent.providerId}::${agent.model}` : '');
    setModelParameters(agent.modelParameters ?? {});
    setSystemPrompt(agent.systemPrompt ?? '');
    setSummarizePrompt(agent.chatConfiguration?.summarizePrompt ?? '');
    setNotificationsEnabled(agent.chatConfiguration?.turnNotificationsEnabled ?? true);
    setNotificationSound(agent.chatConfiguration?.turnNotificationSound ?? CHAT_TURN_NOTIFICATION_DEFAULT_SOUND);
    setSkillIds(agent.chatConfiguration?.skillIds ?? []);
  }
  useEffect(reset, [agentQuery.data]);

  const save = async (next: { selection?: string; prompt?: string; summarize?: string; skillIds?: string[]; notifications?: { enabled: boolean; sound: string }; modelParameters?: ModelParameters } = {}) => {
    if (saving) return;
    const value = next.selection ?? selection;
    const separator = value.indexOf('::');
    const notifications = next.notifications ?? { enabled: notificationsEnabled, sound: notificationSound };
    setSaving(true);
    setError('');
    try {
      const saved = await api.updateAgent(workspaceSlug, CHAT_AGENT_ID, {
        providerId: separator >= 0 ? value.slice(0, separator) : null,
        model: separator >= 0 ? value.slice(separator + 2) : '',
        modelParameters: next.modelParameters ?? modelParameters,
        systemPrompt: next.prompt ?? systemPrompt, summarizePrompt: next.summarize ?? summarizePrompt,
        expectedConfigurationRevision: agentQuery.data?.chatConfiguration?.revision,
        turnNotificationsEnabled: notifications.enabled, turnNotificationSound: notifications.sound,
        ...(next.skillIds === undefined ? {} : { skillIds: next.skillIds }),
      });
      queryClient.setQueryData(['agent', CHAT_AGENT_ID], saved);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.message ? cause.message : t('assistant:configuration.saveFailed'));
      reset();
    } finally { setSaving(false); }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(40rem,85vh)] w-[calc(100%-2rem)] max-w-3xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="px-6 pt-6">
          <DialogTitle>{t('assistant:settings.title')}</DialogTitle>
          <DialogDescription>{t('assistant:settings.description')}</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1">
          <nav aria-label={t('assistant:settings.title')} className="flex w-14 shrink-0 flex-col gap-1 px-3 pb-6 pt-4 sm:w-44">
            {SETTINGS_SECTIONS.map((item) => {
              const selected = section === item.value;
              return (
                <button key={item.value} type="button" aria-current={selected ? 'true' : undefined} aria-label={t(`assistant:settings.${item.value}`)} onClick={() => onSectionChange(item.value)}
                  className={cn('wl-press flex items-center justify-center gap-2 rounded-md px-2.5 py-2 text-left text-[13px] sm:justify-start', selected ? 'bg-brand-subtle font-semibold' : 'text-muted-foreground hover:bg-surface-subtle hover:text-foreground', focusRingInset)}>
                  <item.icon className={cn('size-4 shrink-0', selected && 'text-brand-text')} aria-hidden="true" />
                  <span className="hidden truncate sm:inline">{t(`assistant:settings.${item.value}`)}</span>
                </button>
              );
            })}
          </nav>
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto border-l border-border [scrollbar-gutter:stable]">
            {section === 'channels' ? <ChannelConfiguration /> : null}
            {section === 'configuration' ? (
              <Configuration providers={providersQuery.data ?? []} skills={skillsQuery.data ?? []} selectedSkillIds={skillIds}
                onSkillIdsChange={(ids) => { setSkillIds(ids); void save({ skillIds: ids }); }}
                skillsLoading={skillsQuery.isLoading} skillsLoadFailed={skillsQuery.isError}
                modelParameters={modelParameters}
                onModelParametersChange={(parameters) => { setModelParameters(parameters); void save({ modelParameters: parameters }); }}
                selection={selection}
                onSelectionChange={(value) => { setSelection(value); setModelParameters({}); void save({ selection: value, modelParameters: {} }); }}
                systemPrompt={systemPrompt} onPromptChange={setSystemPrompt} onPromptSave={() => { if (systemPrompt !== (agentQuery.data?.systemPrompt ?? '')) void save(); }}
                summarizePrompt={summarizePrompt} onSummarizePromptChange={setSummarizePrompt} onSummarizePromptSave={() => { if (summarizePrompt !== (agentQuery.data?.chatConfiguration?.summarizePrompt ?? '')) void save(); }}
                turnNotificationsEnabled={notificationsEnabled} turnNotificationSound={notificationSound}
                onTurnNotificationsChange={(enabled, sound) => { setNotificationsEnabled(enabled); setNotificationSound(sound); void save({ notifications: { enabled, sound } }); }}
                saving={saving} error={error} loading={agentQuery.isLoading}
                loadFailed={agentQuery.isError} providersLoading={providersQuery.isLoading} providersLoadFailed={providersQuery.isError}
                onReload={() => { void agentQuery.refetch(); void providersQuery.refetch(); void skillsQuery.refetch(); }} />
            ) : null}
            {section === 'memories' ? <Memories /> : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
