import type { TFunction } from 'i18next';
import type { AgentTeamRunCurrentView, AgentTeamRunView } from '@worklite/contracts';

type RoleIdentity = { role: string; roleName: string | null };

// Custom roles carry a generated id, so their captured display name wins over the built-in label.
export function teamRoleLabel(tTeams: TFunction<'coders'>, task: RoleIdentity): string {
  return task.roleName ?? tTeams(`role.${task.role.replaceAll('-', '_')}` as never, { defaultValue: task.role });
}

// Collapsed-card role label: the single active role, or a count when several role tasks run in parallel.
export function teamCurrentLabel(t: TFunction<'assistant'>, tTeams: TFunction<'coders'>, current: AgentTeamRunCurrentView): string {
  const role = teamRoleLabel(tTeams, current);
  if (current.activeCount <= 1) return role;
  return current.activeRoleCount > 1
    ? t('teamRun.activeRoles', { count: current.activeCount })
    : t('teamRun.parallelRole', { role, count: current.activeCount });
}

export function isSettledTeamRun(run: Pick<AgentTeamRunView, 'status'>): boolean {
  return run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled';
}

