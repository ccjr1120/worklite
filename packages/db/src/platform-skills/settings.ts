import { toolInput, NAVIGATION_TARGETS } from './shared';
import type { PlatformSkillModule } from './types';

export const settingsSkill: PlatformSkillModule = {
  name: 'worklite-settings',
  description: 'Appearance and UI navigation',
  ruleTopics: ["navigation"],
  tools: [
    ['scripts/update-settings.mjs', 'Change the persisted appearance setting.', toolInput({
    appearance: { type: 'string', enum: ['system', 'light', 'dark'] },
  }, ['appearance'])],
    ['scripts/navigate.mjs', 'Move the user\'s browser to a WorkLite page, or to a Workflow editor with /workflows/<workflowId-or-name>; a name must be unique.', toolInput({
    target: { anyOf: [
      { type: 'string', enum: NAVIGATION_TARGETS },
      { type: 'string', pattern: '^/workflows/.+', description: '/workflows/<workflowId-or-name>' },
    ] },
  }, ['target'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/update-settings.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, oneOf, print } from './lib.mjs';
const raw = input();
exactKeys(raw, ['appearance']);
const body = {};
if ('appearance' in raw) body.appearance = oneOf(raw.appearance, 'appearance', ['system', 'light', 'dark']);
if (Object.keys(body).length === 0) throw new Error('At least one setting is required.');
const settings = await call('/settings', { method: 'PATCH', body });
print({ worklite: { type: 'settings', appearance: settings.appearance }, data: settings });
`],
    ['scripts/navigate.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, oneOf, print, requiredString } from './lib.mjs';
const raw = input();
exactKeys(raw, ['target']);
const value = requiredString(raw.target, 'target', 240);
let target;
if (value.startsWith('/workflows/')) {
  // Resolve one workflow by exact id first, then by exact unique name, and send the canonical editor target.
  const reference = value.slice('/workflows/'.length);
  const workflows = await call('/workflows');
  const byId = workflows.find((workflow) => workflow.id === reference);
  const byName = workflows.filter((workflow) => workflow.name === reference);
  const workflow = byId ?? (byName.length === 1 ? byName[0] : null);
  if (!workflow) throw new Error(byName.length > 1 ? 'Multiple Workflows share this name; navigate by workflowId.' : 'Workflow not found.');
  target = '/workflows/' + workflow.id;
} else {
  target = oneOf(value, 'target', ['home', 'chat', 'skills', 'mcp-servers', 'model-providers', 'logs', 'agents', 'settings-appearance', 'settings-usage', 'settings-audit-log']);
}
const action = await call('/navigation/resolve', { method: 'POST', body: { target } });
print({ worklite: action });
`]
  ],
};
