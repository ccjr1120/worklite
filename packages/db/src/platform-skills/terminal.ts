import { toolInput } from './shared';
import type { PlatformSkillModule } from './types';

export const terminalSkill: PlatformSkillModule = {
  name: 'worklite-terminal',
  description: 'Host terminal',
  ruleTopics: ["terminal"],
  tools: [
  ],
  runtimeTools: [
    ['__runtime__/run-host-command', 'run_host_command', 'Execute one complete local shell command through /bin/zsh -lc and return its exit code, stdout, stderr and duration. This is a general terminal with no command allow-list: pipelines, redirects, command substitution and arbitrary local CLIs are allowed. Use it for everyday installs, system/version information, CLI/query commands, ordinary file management outside project repositories and short non-repository scripts; use run_agent to an Agent for all repository work, including architecture/source inspection, git checks, commits, merges, cleanup, code changes, validation/build/test, deployment and follow-up verification. Read saved Agent records for status. cwd must be an absolute existing directory and defaults to the configured cwd or the user home. stdin is closed; requests that need a TTY fail or time out. Output and time are bounded, and a timeout terminates the process group.', toolInput({
    command: { type: 'string', minLength: 1, maxLength: 20000, description: 'Complete zsh command. Shell syntax such as pipelines, redirects and substitutions is allowed.' },
    cwd: { type: 'string', maxLength: 4096, description: 'Optional absolute path to an existing accessible directory; omitted uses WORKLITE_CHAT_HOST_COMMAND_DEFAULT_CWD or the user home.' },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 900000, description: 'Optional per-call timeout in milliseconds; defaults to WORKLITE_CHAT_HOST_COMMAND_TIMEOUT_MS (120000) and is capped by WORKLITE_CHAT_HOST_COMMAND_MAX_TIMEOUT_MS, with a hard ceiling of 900000.' },
  }, ['command'])]
  ],
  files: [
  ],
};
