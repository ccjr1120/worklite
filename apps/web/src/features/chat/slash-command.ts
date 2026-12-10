export type SlashCommand = 'new' | 'clear' | 'resume';

export const SLASH_COMMANDS: ReadonlyArray<{ id: SlashCommand; description: string }> = [
  { id: 'new', description: '新建群聊' },
  { id: 'clear', description: '新建群聊' },
  { id: 'resume', description: '恢复最近的群聊' },
];

/** How many recent groups `/resume` lists. */
export const RESUME_LIMIT = 20;

/** The command word when the whole input is a single `/word`; anything else (text before, spaces, newlines) is a normal message. */
export function findSlashQuery(text: string): string | null {
  const match = /^\/(\S*)$/.exec(text);
  return match ? match[1] : null;
}

export function matchingCommands(query: string): typeof SLASH_COMMANDS {
  const needle = query.toLowerCase();
  return SLASH_COMMANDS.filter((command) => command.id.startsWith(needle));
}
