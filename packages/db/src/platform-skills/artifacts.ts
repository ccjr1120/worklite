import { toolInput } from './shared';
import type { PlatformSkillModule } from './types';

export const artifactsSkill: PlatformSkillModule = {
  name: 'worklite-artifacts',
  description: 'Local image and file artifacts',
  ruleTopics: ["files"],
  tools: [
    ['scripts/upload-local-files.mjs', 'Attach existing local files (20 MB each, 40 MB total). Return their Markdown in order.', toolInput({
    files: { type: 'array', minItems: 1, maxItems: 8, items: toolInput({
      path: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^/', description: 'Existing absolute file path on the API host; input only, never echoed.' },
    }, ['path']) },
  }, ['files'])],
    ['scripts/upload-local-images.mjs', 'Attach local PNG, JPEG, GIF or WebP images (10 MB each, 40 MB total). Return their Markdown verbatim.', toolInput({
    files: { type: 'array', minItems: 1, maxItems: 8, items: toolInput({
      path: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^/', description: 'Existing absolute image path on the API host; input only, never echoed.' },
      description: { type: 'string', minLength: 1, maxLength: 200, pattern: String.raw`^[^/\\\x00-\x1f\x7f\u2028\u2029]+$`, description: 'Optional single-line image description, without path separators. Defaults to an image number.' },
    }, ['path']) },
  }, ['files'])]
  ],
  runtimeTools: [

  ],
  files: [
    ['scripts/upload-local-files.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print } from './lib.mjs';
const raw = input(); exactKeys(raw, ['files']);
const data = await call('/artifacts/local-files', { method: 'POST', body: raw });
print({ worklite: { type: 'snapshot' }, data });
`],
    ['scripts/upload-local-images.mjs', `#!/usr/bin/env node
import { call, exactKeys, input, print } from './lib.mjs';
const raw = input(); exactKeys(raw, ['files']);
const data = await call('/artifacts/local-images', { method: 'POST', body: raw });
// Return the API payload. The execution boundary validates it and removes transport diagnostics.
print(data);
`]
  ],
};
