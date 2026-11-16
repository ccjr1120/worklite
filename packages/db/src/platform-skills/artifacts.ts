import { toolInput } from './shared';
import type { PlatformSkillModule } from './types';

export const artifactsSkill: PlatformSkillModule = {
  name: 'worklite-artifacts',
  description: 'Local image and file artifacts',
  ruleTopics: ["files"],
  tools: [
    ['scripts/upload-local-files.mjs', 'Register existing local files as persistent workspace Artifacts. Accepts 1-8 regular files of any type as opaque attachments, at most 20 MB each and 40 MB total (WorkLite budgets, not verified iLink limits). Returns data.files with original sanitized basename, sizeBytes, contentUrl and markdown. Include each returned markdown verbatim in the reply for native WeChat file delivery in source order. Absolute paths only; no traversal or symlinks except macOS system aliases. A failed batch registers no records. Registration is not delivery.', toolInput({
    files: { type: 'array', minItems: 1, maxItems: 8, items: toolInput({
      path: { type: 'string', minLength: 1, maxLength: 4096, pattern: '^/', description: 'Existing absolute file path on the API host; input only, never echoed.' },
    }, ['path']) },
  }, ['files'])],
    ['scripts/upload-local-images.mjs', 'Register existing local images as persistent Artifacts in the current workspace and return images with id, name, MIME type, dimensions, sizeBytes, contentUrl and ready-to-render markdown. Include that markdown verbatim in the reply to display images directly in Web Chat. Accepts 1-8 PNG/JPEG/GIF/WebP regular files, 10 MB each, 40 MB per batch, edge <=16384 and <=40 million pixels. Bytes and decoding determine the type. Absolute paths only; traversal and symlinks are rejected except macOS system directory aliases. A failed batch registers no records. Source paths and internal storage keys are never returned.', toolInput({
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
