import { GROUP_MEMBERS, type GroupMemberId } from '@worklite/contracts';
import { cn } from '@/lib/utils';

const tone: Record<GroupMemberId, string> = {
  chat: 'bg-brand text-brand-foreground',
  coder: 'bg-info-subtle text-info',
  books: 'bg-success-subtle text-success',
  ops: 'bg-info-subtle text-info',
  miniprogram: 'bg-success-subtle text-success',
  router: 'bg-foreground text-background',
};

const sizes = { sm: 'size-4 text-[9px]', md: 'size-9 text-sm', lg: 'size-11 text-base' } as const;

/** A member's square avatar: a fixed tone and the first character of the name. */
export function MemberAvatar({ agent, size = 'md', className }: { agent: GroupMemberId; size?: keyof typeof sizes; className?: string }) {
  return <span aria-hidden className={cn('inline-flex shrink-0 select-none items-center justify-center rounded-md font-medium', tone[agent], sizes[size], className)}>
    {GROUP_MEMBERS[agent].charAt(0)}
  </span>;
}

/** The four members in a 2x2 square, as WeChat shows a group. */
export function GroupAvatar() {
  return <span aria-hidden className="grid size-12 shrink-0 grid-cols-2 content-center gap-0.5 rounded-md bg-surface-subtle p-1">
    {(Object.keys(GROUP_MEMBERS) as GroupMemberId[]).map((agent) => <MemberAvatar key={agent} agent={agent} size="sm" className="size-full rounded-sm" />)}
  </span>;
}
