import { useTranslation } from 'react-i18next';
import { LoaderCircle } from 'lucide-react';
import type { ChatSubmissionView } from '@worklite/contracts';
import { useWorkliteUpgradeQuery } from '@/api/queries';
import { StatusBadge } from '@/components/status-badge';
import { TruncatedText } from '@/components/ui/truncated-text';
import { toSingleLine } from '@/lib/single-line';

function UpgradeTask({ jobId }: { jobId: string }) {
  const { t } = useTranslation('assistant');
  const query = useWorkliteUpgradeQuery(jobId);
  const job = query.data;
  const statuses: Record<string, string> = {
    proposed: t('upgrade.phase.proposed'), authorized: t('upgrade.phase.authorized'),
    preflighting: t('upgrade.phase.preflighting'), draining: t('upgrade.phase.draining'),
    frozen: t('upgrade.phase.frozen'), switching: t('upgrade.phase.switching'),
    succeeded: t('upgrade.phase.succeeded'), failed: t('upgrade.phase.failed'),
  };
  const active = job && !['proposed', 'succeeded', 'failed'].includes(job.phase);
  return <div className="space-y-2">
    <p className="flex items-center gap-2 text-[13px] text-muted-foreground" role="status">
      {active || query.isLoading ? <LoaderCircle className="size-3.5 shrink-0 text-brand motion-safe:animate-spin" aria-hidden="true" /> : null}
      {t('upgrade.title')} · {job ? statuses[job.phase] ?? job.phase : t('upgrade.loading')}
    </p>
    {job ? <p className="break-all font-mono text-xs text-muted-foreground">{t('upgrade.version', { version: job.releaseHash.slice(0, 12) })}</p> : null}
    {query.isError ? <p className="text-[13px] text-muted-foreground" role="status">{t(job ? 'upgrade.reconnecting' : 'upgrade.loadFailed')}</p> : null}
    {job?.error ? <TruncatedText as="p" text={toSingleLine(job.error)} title={job.error} className="text-[13px] text-danger" role="alert" /> : null}
  </div>;
}

// Keep task receipts at their original place in the chronological transcript.
export function TaskCard({ submission }: { submission: ChatSubmissionView }) {
  const { t } = useTranslation('assistant');
  return <section tabIndex={-1} className="wl-enter my-4 space-y-3 rounded-xl border border-border bg-surface p-4 shadow-xs outline-none"><TruncatedText as="p" text={toSingleLine(submission.message)} title={submission.message} className="text-sm" />{submission.error ? <div className="space-y-2"><StatusBadge status="failed" label={t('status.failed')} /><TruncatedText as="p" text={toSingleLine(submission.error)} title={submission.error} className="text-[13px] text-danger" role="alert" /></div> : null}{submission.reference?.kind === 'upgrade' ? <UpgradeTask jobId={submission.reference.jobId} /> : null}</section>;
}
