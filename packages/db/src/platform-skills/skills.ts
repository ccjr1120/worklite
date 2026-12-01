import { toolInput, toolString } from './shared';
import type { PlatformSkillModule } from './types';

export const skillsSkill: PlatformSkillModule = {
  name: 'worklite-skills',
  description: 'Shared Skill packages',
  ruleTopics: [],
  tools: [
    ['scripts/create-skill.mjs', 'Create a Skill package. The files must include a root SKILL.md containing the instructions; text files may live in any other path (scripts/ files are executable only with a shebang).', toolInput({
    name: toolString(),
    files: { type: 'array', minItems: 1, maxItems: 100, items: toolInput({ path: toolString('Relative path, such as SKILL.md or scripts/run.sh.'), content: toolString() }, ['path', 'content']) },
  }, ['name', 'files'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/create-skill.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, packageFiles, print, requiredString } from './lib.mjs';
const raw = input();
exactKeys(raw, ['name', 'files']);
const body = { name: requiredString(raw.name, 'name', 120), files: packageFiles(raw.files) };
const resource = await call('/skills', { method: 'POST', body });
print({ worklite: { type: 'resource', resourceType: 'skill', id: resource.id, route: '/skills/' + encodeURIComponent(resource.id) }, data: resource });
`]
  ],
};
