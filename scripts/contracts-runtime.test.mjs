import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Production runs without the TypeScript resolvers provided by Vite or Vitest.
for (const [app, args] of [
  ['api', ['-e', 'const m = require("@worklite/contracts"); if (typeof m.chatAttachmentImagePattern !== "function" || m.REPORT_BACKGROUND_TASK_TOOL.name !== "report_background_task") process.exit(1)']],
  ['gateway', ['--input-type=module', '-e', 'import { modelRequestParameters, REPORT_BACKGROUND_TASK_TOOL } from "@worklite/contracts"; if (typeof modelRequestParameters !== "function" || REPORT_BACKGROUND_TASK_TOOL.name !== "report_background_task") process.exit(1)']],
]) {
  test(`contracts loads in the ${app} production Node runtime`, () => {
    const result = spawnSync(process.execPath, args, {
      cwd: fileURLToPath(new URL(`../apps/${app}/`, import.meta.url)),
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  });
}

test('Gateway loads with Node TypeScript stripping', () => {
  const result = spawnSync(process.execPath, [
    '--no-experimental-transform-types', '--input-type=module', '-e',
    `import assert from 'node:assert/strict';
      import app from './src/index.ts';
      const response = await app.request('/');
      assert.equal(response.status, 200);
      assert.equal((await response.json()).name, 'worklite-gateway');`,
  ], {
    cwd: fileURLToPath(new URL('../apps/gateway/', import.meta.url)),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
});
