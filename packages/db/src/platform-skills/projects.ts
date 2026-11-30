import { toolInput, toolString } from './shared';
import type { PlatformSkillModule } from './types';

export const projectsSkill: PlatformSkillModule = {
  name: 'worklite-projects',
  description: 'Local project discovery and aliases',
  ruleTopics: ["projects"],
  tools: [
    ['scripts/search-local-projects.mjs', 'Locate local project directories from a read-only, metadata-only index when the user names a project or keyword without an absolute path. Returns matching absolute paths with directory name, repository name, display name/description, git remote, current branch, ownership category (company, self, temp, forks, other), score, match reasons, matchedVia ("alias" or "metadata"), and for alias hits the alias and any note. Use it before dispatch_task to resolve the project, then choose a Coder by its current configuration and the task. A user-stated alias is ranked above every metadata field; when an alias target no longer exists the entry is returned with missing: true and a note explaining that the path is stale, so tell the user instead of using it. When nothing matches it returns approximate candidates, which may include alias candidates, and the total indexed project count, so "not indexed" is distinguishable from "does not exist".', toolInput({
    query: toolString('Fuzzy project name or keyword, such as a directory name, repository name, description term, remote path fragment or a user-stated alias.'),
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matches to return; defaults to 10.' },
    refresh: { type: 'boolean', description: 'Force a fresh bounded metadata scan instead of using the cached index.' },
  }, ['query'])],
    ['scripts/list-local-project-aliases.mjs', 'List the saved project alias dictionary: the alias file path plus every alias, its absolute target directory, note and timestamps, with missing: true when the target directory no longer exists. Pass query to filter by alias, path or note. Aliases record only mappings the user explicitly stated between a spoken project name and a local directory.', toolInput({
    query: toolString('Optional case-insensitive filter over the alias, target path and note.'),
  })],
    ['scripts/set-local-project-alias.mjs', 'Record or update one user-stated mapping from a spoken project name to an existing local directory. Use it only when the user explicitly says that a name refers to a directory (for example "dino-datahub 其实就是 company/dino/dino-app"); never guess a mapping, never infer one from a similar name, and never generate aliases in bulk. The alias is case-insensitive and unique; saving the same alias again replaces its target and note. The target must be an existing directory inside the local project root. This tool writes only the alias dictionary file: it never changes project code, reads source files or performs Git operations.', toolInput({
    alias: toolString('The spoken project name exactly as the user says it; Chinese names are allowed.'),
    absolutePath: toolString('Absolute path of the existing target directory. A path relative to the local project root is also accepted.'),
    note: toolString('Optional short note, such as why the name differs from the directory name.'),
  }, ['alias', 'absolutePath'])],
    ['scripts/remove-local-project-alias.mjs', 'Remove one saved project alias when the user says the mapping is wrong or obsolete. This only deletes the dictionary entry; the target directory and any project files or Git state remain untouched.', toolInput({
    alias: toolString('The saved alias to remove, matched case-insensitively.'),
  }, ['alias'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/search-local-projects.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, optionalString, print } from './lib.mjs';
const raw = input(); exactKeys(raw, ['query', 'limit', 'refresh']);
const query = optionalString(raw.query, 'query', 200);
if (!query) throw new Error('query is required.');
if (raw.limit !== undefined && (!Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 50)) throw new Error('limit must be an integer from 1 to 50.');
if (raw.refresh !== undefined && typeof raw.refresh !== 'boolean') throw new Error('refresh must be a boolean.');
const params = new URLSearchParams({ query });
if (raw.limit !== undefined) params.set('limit', String(raw.limit));
if (raw.refresh === true) params.set('refresh', 'true');
const data = await call('/local-projects/search?' + params.toString());
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/list-local-project-aliases.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, optionalString, print } from './lib.mjs';
const raw = input(false); exactKeys(raw, ['query']);
const query = optionalString(raw.query, 'query', 200);
const params = new URLSearchParams();
if (query) params.set('query', query);
const data = await call('/local-projects/aliases' + (params.size ? '?' + params.toString() : ''));
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/set-local-project-alias.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['alias', 'absolutePath', 'note']);
const alias = requiredString(raw.alias, 'alias', 120);
const absolutePath = requiredString(raw.absolutePath, 'absolutePath', 1024);
if (raw.note !== undefined && typeof raw.note !== 'string') throw new Error('note must be a string.');
const note = typeof raw.note === 'string' ? raw.note.trim() : '';
if (note.length > 500) throw new Error('note must be no longer than 500 characters.');
const data = await call('/local-projects/aliases', { method: 'PUT', body: { alias, absolutePath, ...(note ? { note } : {}) } });
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/remove-local-project-alias.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['alias']);
const alias = requiredString(raw.alias, 'alias', 120);
const data = await call('/local-projects/aliases/' + encodeURIComponent(alias), { method: 'DELETE' });
print({ worklite: { type: 'snapshot' }, data });
`]
  ],
};
