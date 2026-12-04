import { useEffect, useId, useState } from 'react';
import { MODEL_REASONING_EFFORTS, MODEL_SERVICE_TIERS, validateModelParameters, type ModelParameters } from '@worklite/contracts';
import { Field } from '@/components/ui/field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

type Props = {
  value: ModelParameters;
  onChange: (value: ModelParameters) => void;
  protocol?: string;
  inheritLabel?: string;
  disabled?: boolean;
  onValidityChange?: (valid: boolean) => void;
};
const INHERIT = 'inherit';

export function ModelParametersFields({ value, onChange, protocol, inheritLabel, disabled, onValidityChange }: Props) {
  const id = useId();
  const serialized = JSON.stringify(value.requestBody ?? {}, null, 2);
  const [json, setJson] = useState(serialized);
  const [error, setError] = useState('');
  useEffect(() => { setJson(serialized); setError(''); onValidityChange?.(true); }, [serialized, onValidityChange]);
  const anthropic = protocol === 'anthropic/messages';
  const structured = anthropic || protocol?.startsWith('openai/') || protocol === 'cli/responses';
  const efforts = anthropic ? MODEL_REASONING_EFFORTS.filter((item) => ['low', 'medium', 'high', 'xhigh', 'max'].includes(item)) : MODEL_REASONING_EFFORTS;
  const tiers = anthropic ? ['default', 'fast'] as const : MODEL_SERVICE_TIERS;
  return <div className="space-y-3">
    {structured ? <div className="grid gap-3 sm:grid-cols-2">
      <Field label="推理强度" htmlFor={`${id}-effort`}>
        <Select value={value.reasoningEffort ?? INHERIT} disabled={disabled || Boolean(error)} onValueChange={(next) => onChange({ ...value, reasoningEffort: next === INHERIT ? undefined : next as ModelParameters['reasoningEffort'] })}>
          <SelectTrigger id={`${id}-effort`}><SelectValue /></SelectTrigger><SelectContent><SelectItem value={INHERIT}>{inheritLabel ?? '未指定（沿用模型／运行时配置）'}</SelectItem>{efforts.map((effort) => <SelectItem key={effort} value={effort}>{effort}</SelectItem>)}</SelectContent>
        </Select>
      </Field>
      <Field label="服务档位" htmlFor={`${id}-tier`}>
        <Select value={value.serviceTier ?? INHERIT} disabled={disabled || Boolean(error)} onValueChange={(next) => onChange({ ...value, serviceTier: next === INHERIT ? undefined : next as ModelParameters['serviceTier'] })}>
          <SelectTrigger id={`${id}-tier`}><SelectValue /></SelectTrigger><SelectContent><SelectItem value={INHERIT}>{inheritLabel ?? '未指定（沿用模型／运行时配置）'}</SelectItem>{tiers.map((tier) => <SelectItem key={tier} value={tier}>{tier === 'fast' ? 'fast（快速模式）' : tier}</SelectItem>)}</SelectContent>
        </Select>
      </Field>
    </div> : null}
    <Field label="请求参数（JSON）" htmlFor={`${id}-json`} error={error} hint="仅用于此处的模型调用。按所选协议填写参数；可用值由模型决定，fast 可能增加费用。">
      <Textarea id={`${id}-json`} className="font-mono text-xs" rows={3} value={json} disabled={disabled} onChange={(event) => {
        const next = event.target.value;
        setJson(next);
        try { validateModelParameters({ ...value, requestBody: JSON.parse(next || '{}') }); event.target.setCustomValidity(''); setError(''); onValidityChange?.(true); }
        catch { const message = '请输入有效的参数 JSON 对象，且不要覆盖模型、消息、工具或流式控制字段。'; event.target.setCustomValidity(message); setError(message); onValidityChange?.(false); }
      }} onBlur={() => {
        if (error) return;
        const requestBody = JSON.parse(json || '{}') as Record<string, unknown>;
        if (JSON.stringify(requestBody) !== JSON.stringify(value.requestBody ?? {})) onChange({ ...value, requestBody });
      }} />
    </Field>
  </div>;
}
