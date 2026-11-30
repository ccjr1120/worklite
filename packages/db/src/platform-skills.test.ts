import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { WORKLITE_MODULE_SKILL_NAMES } from '@worklite/contracts';
import { CHAT_RULES } from './chat-rules';
import { platformSkillPackages } from './platform-skills';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

describe('module platform Skills', () => {
  it('preserves tool contracts and script bytes without duplicate ownership', () => {
    const packages = platformSkillPackages();
    expect(packages.map((pkg) => pkg.name)).toEqual(WORKLITE_MODULE_SKILL_NAMES);
    const tools = packages.flatMap((pkg) => Object.entries(JSON.parse(pkg.files.find((file) => file.path === 'scripts/tools.json')!.content)));
    expect(new Set(tools.map(([key]) => key)).size).toBe(tools.length);
    expect(hash(tools.sort(([a], [b]) => a.localeCompare(b)))).toBe('5fe261b6c539e63cd2cedb849c0115aaed1e9e43dfd6f910df11646d6a7a8441');
    const scripts = new Map<string, { path: string; content: string }>();
    for (const pkg of packages) for (const file of pkg.files.filter((file) => file.path.endsWith('.mjs'))) {
      if (file.path !== 'scripts/lib.mjs') expect(scripts.has(file.path)).toBe(false);
      else if (scripts.has(file.path)) expect(file).toEqual(scripts.get(file.path));
      scripts.set(file.path, file);
    }
    expect(hash([...scripts.values()].sort((a, b) => a.path.localeCompare(b.path)))).toBe('f2f2abe086493c21e4547d2d0125a37eeaf6c503ed7e3435581f7a92baa7755b');
    const agents = packages.find((pkg) => pkg.name === 'worklite-agents')!;
    expect(agents.files.some((file) => file.path === 'scripts/delete-agent.mjs')).toBe(true);
    expect(packages.filter((pkg) => pkg.files.some((file) => file.path === 'scripts/delete-agent.mjs'))).toHaveLength(1);
  });

  it('retains every lazy rule path and makes every package independently runnable', () => {
    const packages = platformSkillPackages();
    const references = packages.flatMap((pkg) => pkg.files.filter((file) => file.path.startsWith('references/')));
    expect(Object.fromEntries(references.map((file) => [file.path, file.content]))).toEqual(
      Object.fromEntries(Object.entries(CHAT_RULES).map(([topic, rule]) => [`references/chat-rules/${topic}.md`, rule.content])),
    );
    expect(references).toHaveLength(Object.keys(CHAT_RULES).length);
    for (const pkg of packages) {
      expect(pkg.files.find((file) => file.path === 'SKILL.md')!.content).toContain(`name: ${pkg.name}`);
      const paths = new Set(pkg.files.map((file) => file.path));
      const manifest = JSON.parse(pkg.files.find((file) => file.path === 'scripts/tools.json')!.content);
      for (const path of Object.keys(manifest).filter((path) => path.startsWith('scripts/'))) expect(paths.has(path)).toBe(true);
      for (const file of pkg.files.filter((file) => file.path.endsWith('.mjs'))) {
        for (const match of file.content.matchAll(/from ['"]\.\/([^'"]+)['"]/g)) expect(paths.has(`scripts/${match[1]}`)).toBe(true);
      }
    }
  });

  it('treats an explicit deploy request as authorization without routine questions', () => {
    const rule = CHAT_RULES.deployment.content;
    expect(rule).toContain('is the authorization: call redeploy directly');
    expect(rule).toContain('do not ask the user for confirmation, environment, version, branch, project, merge strategy');
    expect(rule).toContain('merge to main and deploy');
    expect(rule).toContain('never use it as a confirmation step before a requested deployment');
    expect(rule).toContain('force push or data deletion');
    expect(rule).not.toContain('For upgrades use propose_upgrade, redeploy and inspect_upgrade.');
  });
});
