import { toolInput, toolString } from './shared';
import type { PlatformSkillModule } from './types';

export const deploymentSkill: PlatformSkillModule = {
  name: 'worklite-deployment',
  description: 'WorkLite upgrades and deployment',
  ruleTopics: ["deployment"],
  tools: [
    ['scripts/propose-upgrade.mjs', 'Record a non-executing upgrade proposal that snapshots the current project into an immutable release manifest. Inspect the producing Codex task or Coder Run and its changes first. It does not deploy.', toolInput({
    summary: toolString('What the release contains and why.'),
  }, ['summary'])],
    ['scripts/redeploy.mjs', 'Redeploy WorkLite from the current project in this managed profile when requested. For a combined code-change and redeploy request, dispatch the change to a Coder first and call this after its Run reports success. Repeated calls in the same turn return the same job. Finish the turn after it starts and follow up with inspect_upgrade.', toolInput({
    summary: toolString('What is being deployed.'),
  }, ['summary'])],
    ['scripts/inspect-upgrade.mjs', 'Read an upgrade or redeploy job: release, phase and outcome.', toolInput({
    jobId: toolString(),
  }, ['jobId'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/propose-upgrade.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['summary']);
const executionId = process.env.WORKLITE_CHAT_EXECUTION_ID;
const submissionId = process.env.WORKLITE_CHAT_SUBMISSION_ID;
if (!executionId || !submissionId) throw new Error('Upgrade proposals require a server-bound Chat turn.');
const data = await call('/upgrades', { method: 'POST', body: { summary: requiredString(raw.summary, 'summary', 100000), executionId, submissionId } });
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/redeploy.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['summary']);
const executionId = process.env.WORKLITE_CHAT_EXECUTION_ID;
const submissionId = process.env.WORKLITE_CHAT_SUBMISSION_ID;
const userMessageId = process.env.WORKLITE_CHAT_USER_MESSAGE_ID;
if (!executionId || !submissionId || !userMessageId) throw new Error('Redeployment requires a server-bound Chat user request.');
const data = await call('/upgrades/redeploy', { method: 'POST', body: { summary: requiredString(raw.summary, 'summary', 100000), executionId, submissionId, userMessageId } });
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/inspect-upgrade.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['jobId']);
const data = await call('/upgrades/' + encodeURIComponent(requiredString(raw.jobId, 'jobId', 240)));
print({ worklite: { type: 'snapshot' }, data });
`]
  ],
};
