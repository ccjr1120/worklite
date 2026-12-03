import { toolInput, toolString } from './shared';
import type { PlatformSkillModule } from './types';

export const memorySkill: PlatformSkillModule = {
  name: 'worklite-memory',
  description: 'Durable workspace memories',
  ruleTopics: [],
  tools: [
    ['scripts/search-memories.mjs', 'Search saved facts and preferences by keyword. Filter by category when useful. All keywords must match literally, case-insensitively. Use this on demand before relying on earlier facts. Only rule-category memories are loaded into the prompt at turn start; all others are on demand.', toolInput({
    query: { type: 'string', minLength: 1, maxLength: 240, description: 'Relevant project or topic keywords, separated by spaces.' },
    category: { type: 'string', enum: ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'] },
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum results; defaults to 20.' },
  }, ['query'])],
    ['scripts/list-memories.mjs', 'Read one saved memory or list all only on request. For task context use search_memories with relevant keywords; never list all memories automatically at turn start.', toolInput({
    category: { type: 'string', enum: ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'], description: 'Optional category filter.' },
    memoryId: toolString('Optional memory id from search results or a previous list; returns that single entry\'s full text.'),
  })],
    ['scripts/save-memory.mjs', 'Save a durable user-stated preference, fact or correction. Save only what the user stated or asked to remember. Do not save transient task details, credentials, API keys or secrets. Memories are stored in this workspace. Rule entries are included in requests to the configured Chat model. Use category rule for explicit standing instructions. The workspace holds at most 100 memories; if full, update an existing matching entry or ask which entry to remove.', toolInput({
    content: toolString('One self-contained memory in the user\'s language.'),
    category: { type: 'string', enum: ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'], description: 'Memory category; defaults to preference. All categories are searched on demand.' },
  }, ['content'])],
    ['scripts/update-memory.mjs', 'Replace the content and/or category of one saved long-term memory identified by its id from list_memories. At least one of content or category is required.', toolInput({
    memoryId: toolString('Memory id from list_memories.'),
    content: toolString('Replacement content.'),
    category: { type: 'string', enum: ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'], description: 'Replacement category.' },
  }, ['memoryId'])],
    ['scripts/delete-memory.mjs', 'Delete one saved long-term memory identified by its id from list_memories, when it is wrong or obsolete.', toolInput({
    memoryId: toolString('Memory id from list_memories.'),
  }, ['memoryId'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/search-memories.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, oneOf, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['query', 'category', 'limit']);
const query = requiredString(raw.query, 'query', 240);
const params = new URLSearchParams({ query });
if (raw.category !== undefined) params.set('category', oneOf(raw.category, 'category', ['rule', 'preference', 'project', 'project_state', 'workflow', 'other']));
if (raw.limit !== undefined) {
  if (!Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > 100) throw new Error('limit must be an integer from 1 to 100.');
  params.set('limit', String(raw.limit));
}
const data = await call('/chat/memories?' + params);
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/list-memories.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, oneOf, optionalString, print } from './lib.mjs';
const raw = input(false);
exactKeys(raw, ['category', 'memoryId']);
const CATEGORIES = ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'];
const category = raw.category === undefined ? undefined : oneOf(raw.category, 'category', CATEGORIES);
const memoryId = optionalString(raw.memoryId, 'memoryId', 240);
if (memoryId) {
  const data = await call('/chat/memories/' + encodeURIComponent(memoryId));
  print({ worklite: { type: 'snapshot' }, data });
} else {
  const data = await call('/chat/memories' + (category ? '?category=' + encodeURIComponent(category) : ''));
  print({ worklite: { type: 'snapshot' }, data });
}
`],
    ['scripts/save-memory.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, oneOf, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['content', 'category']);
const content = requiredString(raw.content, 'content', 2000);
const CATEGORIES = ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'];
const category = raw.category === undefined ? undefined : oneOf(raw.category, 'category', CATEGORIES);
// The server conversation context records which conversation produced this memory.
const sourceConversationId = process.env.WORKLITE_CHAT_EXECUTION_ID || undefined;
const data = await call('/chat/memories', { method: 'POST', body: { content, ...(category ? { category } : {}), ...(sourceConversationId ? { sourceConversationId } : {}) } });
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/update-memory.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, oneOf, optionalString, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['memoryId', 'content', 'category']);
const memoryId = requiredString(raw.memoryId, 'memoryId', 240);
const content = optionalString(raw.content, 'content', 2000);
const CATEGORIES = ['rule', 'preference', 'project', 'project_state', 'workflow', 'other'];
const category = raw.category === undefined ? undefined : oneOf(raw.category, 'category', CATEGORIES);
if (content === undefined && category === undefined) throw new Error('At least one of content or category is required.');
const data = await call('/chat/memories/' + encodeURIComponent(memoryId), { method: 'PATCH', body: { ...(content === undefined ? {} : { content }), ...(category === undefined ? {} : { category }) } });
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/delete-memory.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print, requiredString } from './lib.mjs';
const raw = input(); exactKeys(raw, ['memoryId']);
const memoryId = requiredString(raw.memoryId, 'memoryId', 240);
await call('/chat/memories/' + encodeURIComponent(memoryId), { method: 'DELETE' });
print({ worklite: { type: 'snapshot' }, data: { deleted: memoryId } });
`]
  ],
};
