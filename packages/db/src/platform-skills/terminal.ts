import { toolInput, toolString } from './shared';
import type { PlatformSkillModule } from './types';

export const terminalSkill: PlatformSkillModule = {
  name: 'worklite-terminal',
  description: 'Host terminal and legacy page reads',
  ruleTopics: ["terminal"],
  tools: [
    ['scripts/web-fetch.mjs', 'Fetch one public http(s) page and return its readable text with the page title. Redirects, response size and time are bounded, and the text is truncated with an explicit marker when it exceeds maxChars. Use it to read a known public URL; do not delegate web reading to a Coder Run.', toolInput({
    url: toolString('Absolute http or https URL.'),
    maxChars: { type: 'integer', minimum: 500, maximum: 20000, description: 'Maximum extracted characters; defaults to 8000.' },
  }, ['url'])]
  ],
  runtimeTools: [
    ['__runtime__/run-host-command', 'run_host_command', 'Execute one complete local shell command through /bin/zsh -lc and return its exit code, stdout, stderr and duration. This is a general terminal with no command allow-list: pipelines, redirects, command substitution and arbitrary local CLIs are allowed. Use it for everyday installs, system/version information, CLI/query commands, ordinary file management outside project repositories and short non-repository scripts; use run_agent to an Agent for all repository work, including architecture/source inspection, git checks, commits, merges, cleanup, code changes, validation/build/test, deployment and follow-up verification. Read saved Agent records for status. cwd must be an absolute existing directory and defaults to the configured cwd or the user home. stdin is closed; requests that need a TTY fail or time out. Output and time are bounded, and a timeout terminates the process group.', toolInput({
    command: { type: 'string', minLength: 1, maxLength: 20000, description: 'Complete zsh command. Shell syntax such as pipelines, redirects and substitutions is allowed.' },
    cwd: { type: 'string', maxLength: 4096, description: 'Optional absolute path to an existing accessible directory; omitted uses WORKLITE_CHAT_HOST_COMMAND_DEFAULT_CWD or the user home.' },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 900000, description: 'Optional per-call timeout in milliseconds; defaults to WORKLITE_CHAT_HOST_COMMAND_TIMEOUT_MS (120000) and is capped by WORKLITE_CHAT_HOST_COMMAND_MAX_TIMEOUT_MS, with a hard ceiling of 900000.' },
  }, ['command'])]
  ],
  files: [
    ['scripts/web-fetch.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['url', 'maxChars']);
const url = requiredString(raw.url, 'url', 2000);
if (raw.maxChars !== undefined && (!Number.isInteger(raw.maxChars) || raw.maxChars < 500 || raw.maxChars > 20000)) throw new Error('maxChars must be an integer from 500 to 20000.');
const data = await call('/web-search/fetch', { method: 'POST', body: { url, ...(raw.maxChars === undefined ? {} : { maxChars: raw.maxChars }) } });
print({ worklite: { type: 'snapshot' }, data });
`]
  ],
};
