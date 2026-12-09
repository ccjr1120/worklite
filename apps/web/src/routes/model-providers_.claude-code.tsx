import { LOCAL_CLAUDE_MODEL_ROLES, type LocalClaudeProxyModels } from '@worklite/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { toast } from '@/components/ui/toast';
import { api } from '@/api/client';
import { useModelProvidersQuery } from '@/api/queries';
import { ErrorState } from '@/components/error-state';
import { PageContainer, PageHeading } from '@/components/page-heading';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';

export const Route = createFileRoute('/model-providers_/claude-code')({ component: LocalClaudeProxyPage });

const proxyKey = ['local-claude-proxy'] as const;
const unsetModels: LocalClaudeProxyModels = { default: null, haiku: null, sonnet: null, opus: null, fable: null, subagent: null };
const unsetModelValue = 'unset';

const MODEL_ROLE_LABELS: Record<(typeof LOCAL_CLAUDE_MODEL_ROLES)[number], string> = {
  default: '默认模型',
  haiku: 'Haiku 模型',
  sonnet: 'Sonnet 模型',
  opus: 'Opus 模型',
  fable: 'Fable 模型',
  subagent: '子代理默认模型',
};

function LocalClaudeProxyPage() {
  const queryClient = useQueryClient();
  const proxy = useQuery({ queryKey: proxyKey, queryFn: api.localClaudeProxy });
  const providers = useModelProvidersQuery('personal');
  const [draft, setDraft] = useState<Partial<LocalClaudeProxyModels>>({});
  const models = (providers.data ?? [])
    .filter((provider) => provider.protocol === 'anthropic/messages' && provider.status === 'connected')
    .flatMap((provider) => provider.models.map((model) => `${provider.name}/${model}`));
  const selection = { ...unsetModels, ...proxy.data?.models, ...draft };
  const selectionAvailable = selection.default !== null &&
    Object.values(selection).every((model) => model === null || models.includes(model));

  const update = useMutation({
    mutationFn: (models: LocalClaudeProxyModels | null) => api.updateLocalClaudeProxy({ models }),
    onSuccess(result) {
      queryClient.setQueryData(proxyKey, result);
      setDraft({});
      toast.success(result.enabled ? '已应用，请重启 Claude Code。' : '已恢复，请重启 Claude Code。');
    },
  });

  return (
    <PageContainer width="form">
      <WorkspaceChrome crumbs={[{ label: '模型提供商', to: '/model-providers' }, { label: '本机 Claude Code 代理' }]} />
      <PageHeading title="本机 Claude Code 代理" description="让本机 Claude Code 使用 WorkLite 网关。应用后请重启 Claude Code，并保持 WorkLite 网关运行。" />
      {proxy.isPending ? <p role="status" className="text-sm text-muted-foreground">正在读取 Claude Code 代理配置…</p> :
        proxy.isError ? <ErrorState title="无法读取 Claude Code 代理配置" description={proxy.error.message} onAction={() => void proxy.refetch()} /> : (
          <form
            className="grid gap-4 rounded-xl border border-border bg-surface p-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (selectionAvailable && !update.isPending) update.mutate(selection);
            }}
          >
            <p className="text-sm font-medium">{proxy.data.enabled ? '已接入 WorkLite 网关' : '未接入 WorkLite 网关'}</p>
            {providers.isError ? <p role="alert" className="text-sm text-danger">无法加载网关模型。</p> : null}
            {providers.isSuccess && models.length === 0 ? <p className="text-sm text-muted-foreground">请先添加使用 Anthropic Messages 协议的模型提供商，并配置模型。</p> : null}
            <div className="grid gap-4 sm:grid-cols-2">
              {LOCAL_CLAUDE_MODEL_ROLES.map((role) => {
                const fieldId = `local-claude-model-${role}`;
                const value = selection[role];
                const unsetLabel = role === 'fable' || role === 'subagent'
                  ? '不指定'
                  : '使用默认模型';
                return (
                  <Field key={role} label={MODEL_ROLE_LABELS[role]} htmlFor={fieldId}>
                    <Select
                      value={value ?? (role === 'default' ? '' : unsetModelValue)}
                      onValueChange={(model) => setDraft((current) => ({ ...current, [role]: model === unsetModelValue ? null : model }))}
                      disabled={update.isPending || models.length === 0}
                    >
                      <SelectTrigger id={fieldId}><SelectValue placeholder="选择模型" /></SelectTrigger>
                      <SelectContent>
                        {role === 'default' ? null : <SelectItem value={unsetModelValue}>{unsetLabel}</SelectItem>}
                        {value && !models.includes(value) ? <SelectItem value={value} disabled>{value}</SelectItem> : null}
                        {models.map((model) => <SelectItem key={model} value={model}>{model}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </Field>
                );
              })}
            </div>
            {update.error ? <p role="alert" className="text-sm text-danger">{update.error.message}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={!selectionAvailable || update.isPending}>应用到 Claude Code</Button>
              {proxy.data.enabled ? (
                <Button type="button" variant="secondary" disabled={update.isPending} onClick={() => update.mutate(null)}>
                  恢复切换前配置
                </Button>
              ) : null}
            </div>
          </form>
        )}
    </PageContainer>
  );
}
