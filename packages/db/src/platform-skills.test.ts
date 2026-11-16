import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { WORKLITE_MODULE_SKILL_NAMES } from '@worklite/contracts';
import { CHAT_RULES } from './chat-rules';
import { legacyPlatformSkillPackageFiles, platformSkillPackages } from './platform-skills';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

describe('module platform Skills', () => {
  it('preserves every pre-split tool contract and script byte without duplicate ownership', () => {
    const packages = platformSkillPackages();
    expect(packages.map((pkg) => pkg.name)).toEqual(WORKLITE_MODULE_SKILL_NAMES);
    const tools = packages.flatMap((pkg) => Object.entries(JSON.parse(pkg.files.find((file) => file.path === 'scripts/tools.json')!.content)));
    expect(new Set(tools.map(([key]) => key)).size).toBe(tools.length);
    // Captured from main 01d6e2a before extraction. Includes names, descriptions, schemas,
    // script bodies and return envelopes; update only for an intentional contract change.
    expect(hash(tools.sort(([a], [b]) => a.localeCompare(b)))).toBe('36c9a352318392b83a4e955e68aee29e8bc73910ebecdf3415bc2caed698a70f');
    const scripts = new Map<string, { path: string; content: string }>();
    for (const pkg of packages) for (const file of pkg.files.filter((file) => file.path.endsWith('.mjs'))) {
      if (file.path !== 'scripts/lib.mjs') expect(scripts.has(file.path)).toBe(false);
      else if (scripts.has(file.path)) expect(file).toEqual(scripts.get(file.path));
      scripts.set(file.path, file);
    }
    expect(hash([...scripts.values()].sort((a, b) => a.path.localeCompare(b.path)))).toBe('fd65128889ea7d4bd63523392b61dc8aaafba59e04cce2448747afda575b9fb5');
    const agents = packages.find((pkg) => pkg.name === 'worklite-agents')!;
    expect(agents.files.some((file) => file.path === 'scripts/delete-agent.mjs')).toBe(true);
    expect(packages.filter((pkg) => pkg.files.some((file) => file.path === 'scripts/delete-agent.mjs'))).toHaveLength(1);
    expect(legacyPlatformSkillPackageFiles().map((file) => file.path)).toEqual(['SKILL.md']);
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
});
