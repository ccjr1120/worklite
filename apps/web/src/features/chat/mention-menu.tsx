import { GROUP_AGENTS, type GroupAgentId } from '@worklite/contracts';
import { cn } from '@/lib/utils';

export const mentionListId = 'mention-members';
export const mentionOptionId = (agent: GroupAgentId) => `mention-${agent}`;

/** The member menu above the input. Arrow keys and Enter are handled by the input; touch picks by tap. */
export function MentionMenu({ members, active, onPick }: { members: GroupAgentId[]; active: number; onPick: (agent: GroupAgentId) => void }) {
  return <ul id={mentionListId} role="listbox" aria-label="成员"
    className="absolute inset-x-0 bottom-full z-10 mb-2 overflow-hidden rounded-md border border-border bg-surface-raised py-1 shadow-lg">
    {/* Keyboard selection stays on the input (aria-activedescendant); the options only add tap selection. */}
    {members.map((agent, index) => // eslint-disable-next-line jsx-a11y/click-events-have-key-events
    <li key={agent} id={mentionOptionId(agent)} role="option" aria-selected={index === active}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onPick(agent)}
      className={cn('cursor-pointer px-4 py-3 text-sm active:bg-surface-subtle md:px-3 md:py-1.5', index === active ? 'bg-surface-subtle' : 'hover:bg-surface-subtle')}>
      {GROUP_AGENTS[agent]}
    </li>)}
  </ul>;
}
