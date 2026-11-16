import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { mkdir, mkdtemp, rm, stat, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eq } from 'drizzle-orm';
import { agents, agentSkills, agentExecutions, chatConfigurations, skills, coders, platformSkillPackageFiles, platformSkillPackages, createDb, initializeDatabase, type Database } from '@worklite/db';
import { WorkspaceResourcesService } from '../teams/team-resources.service';
import { AgentTeamConfigurationService } from '../coders/coder-configuration.service';
import { IsolatedAgentInvocationService } from './isolated-agent-invocation.service';
import { WORKLITE_MODULE_SKILL_NAMES } from '@worklite/contracts';
import { localSkillId } from '../skills/local-skill-source';

// Local directory Skills enter the same skills/skill_files rows as imported
// Skills, so this walks the whole supported path: scan -> list -> role capture
// -> runtime prompt and skill_reference.
const gateway = vi.hoisted(() => ({ runWorkflowAgent: vi.fn() }));
vi.mock('@worklite/model-gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@worklite/model-gateway')>()),
  createModelGateway: () => ({ runWorkflowAgent: gateway.runWorkflowAgent }),
}));

let db: Database | undefined;
let root: string | undefined;
let platformRoot: string | undefined;
let previousRoot: string | undefined;
let previousPlatformRoot: string | undefined;

afterEach(async () => {
  db?.$client.close();
  db = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  if (platformRoot) await rm(platformRoot, { recursive: true, force: true });
  platformRoot = undefined;
  if (previousRoot === undefined) delete process.env.WORKLITE_LOCAL_SKILLS_DIR;
  else process.env.WORKLITE_LOCAL_SKILLS_DIR = previousRoot;
  previousRoot = undefined;
  if (previousPlatformRoot === undefined) delete process.env.WORKLITE_PLATFORM_SKILLS_DIR;
  else process.env.WORKLITE_PLATFORM_SKILLS_DIR = previousPlatformRoot;
  previousPlatformRoot = undefined;
});

const skillMarkdown = `---
name: dino-account
version: 1.2.0
description: "Dino 账号（daily）"
metadata:
  bins: ["dino-cli"]
---

# dino-account

Use \`dino-cli account current\` before any account command.
`;

async function setup() {
  root = await mkdtemp(join(tmpdir(), 'worklite-local-pipeline-'));
  await mkdir(join(root, 'dino-account', 'references'), { recursive: true });
  await writeFile(join(root, 'dino-account', 'SKILL.md'), skillMarkdown);
  await writeFile(join(root, 'dino-account', 'references', 'commands.md'), 'account login -e <email>\n');
  await mkdir(join(root, 'unsupported'), { recursive: true });
  await writeFile(join(root, 'unsupported', 'SKILL.md'), skillMarkdown);
  await mkdir(join(root, 'unsupported', 'assets'), { recursive: true });
  await writeFile(join(root, 'unsupported', 'assets', 'logo.txt'), 'logo');

  previousRoot = process.env.WORKLITE_LOCAL_SKILLS_DIR;
  process.env.WORKLITE_LOCAL_SKILLS_DIR = root;
  // Sync also writes the WorkLite platform Skill, so the platform root is temporary too.
  platformRoot = await mkdtemp(join(tmpdir(), 'worklite-platform-pipeline-'));
  previousPlatformRoot = process.env.WORKLITE_PLATFORM_SKILLS_DIR;
  process.env.WORKLITE_PLATFORM_SKILLS_DIR = platformRoot;

  const database = createDb(':memory:');
  db = database;
  await initializeDatabase(database);
  database.insert(coders).values({
    id: 'company_coder',
    workspaceId: 'workspace_personal',
    name: 'Company Project',
    description: '',
    processId: 'bmad-tea',
    processVersion: '1',
    roles: [],
  }).run();
  const workspaces = { getWorkspace: async () => ({ id: 'workspace_personal', slug: 'personal', name: 'Personal' }) };
  const resources = new WorkspaceResourcesService(database, workspaces as never, {} as never, {} as never, {} as never);
  const configuration = new AgentTeamConfigurationService(database, {
    publicModelRuntime: async () => ({ protocol: 'anthropic/messages' }),
    reconcileWorkspaceSkills: (workspaceId: string) => resources.reconcileWorkspaceSkills(workspaceId),
  } as never);
  return { resources, configuration, root };
}

function role(roleId: string, skillIds: string[]) {
  return {
    role: roleId,
    publicModelId: '',
    instructions: 'Run the checks.',
    entryPoints: [],
    skillIds,
    mcpServerIds: [],
    toolNames: roleId === 'test_runner' ? ['bash', 'read'] : ['read'],
  };
}

describe('Local directory Skill pipeline', () => {
  it('scans into the Skill list, captures a role snapshot and reaches the runtime prompt', async () => {
    const { resources, configuration } = await setup();
    const skillId = localSkillId('workspace_personal', 'dino-account');
    const list = await resources.skills({} as Request, 'personal');
    const local = list.find((skill) => skill.id === skillId);
    expect(local).toMatchObject({
      name: 'dino-account',
      source: 'local',
      version: '1.2.0',
      validation: 'valid',
      description: 'Dino 账号（daily）',
      metadata: { bins: ['dino-cli'] },
    });
    expect(local?.files.map((file) => file.path)).toEqual(['SKILL.md', 'references/commands.md']);

    // Loading the list again reconciles the same directory without creating duplicates.
    const repeated = await resources.skills({} as Request, 'personal');
    expect(repeated.filter((skill) => skill.id === skillId)).toHaveLength(1);

    const team = await configuration.update('workspace_personal', 'company_coder', {
      roles: [
        role('router', []),
        role('test_designer', []),
        role('test_runner', [skillId]),
      ],
    });
    const testRunner = team.roles.find((item) => item.role === 'test_runner')!;
    expect(testRunner.skills.map((item) => item.id)).toEqual([skillId]);
    expect(testRunner.skills[0]?.instructions).toContain('dino-cli account current');
    expect(testRunner.skills[0]?.files.map((file) => file.path)).toEqual(['SKILL.md', 'references/commands.md']);

    let captured: { systemPrompt: string; builtinTools: Array<{ name: string }>; executeTool: (call: unknown) => Promise<{ type: string; value: string }> } | undefined;
    let referenceResult: { type: string; value: string } | undefined;
    gateway.runWorkflowAgent.mockImplementation(async (request: typeof captured) => {
      captured = request;
      referenceResult = await request!.executeTool({ toolName: 'skill_reference', input: { skillId, path: 'references/commands.md' } });
      return { text: 'ok' };
    });
    const invocation = new IsolatedAgentInvocationService(
      { publicModelCandidates: async () => [{ provider: {}, model: 'model' }] } as never,
      {} as never,
      { discover: async () => [] } as never,
      { toolDefinitions: (names?: readonly string[]) => (names ?? []).map((name) => ({ name, description: '', inputSchema: { type: 'object' } })) } as never,
    );

    await invocation.execute({
      workspaceId: 'workspace_personal',
      publicModelId: 'public/model',
      systemPrompt: testRunner.instructions,
      context: { goal: 'validate the dino exam flow' },
      skills: testRunner.skills,
      mcpRuntimes: [],
      builtinToolNames: testRunner.toolNames,
      role: 'test_runner',
      projectDirectory: '/tmp/project',
      signal: new AbortController().signal,
    });

    expect(captured?.systemPrompt).toContain('Use `dino-cli account current` before any account command.');
    expect(captured?.systemPrompt).toContain('Skills assigned to this role are already loaded');
    expect(captured?.systemPrompt).toContain('references/commands.md');
    expect(captured?.builtinTools.map((tool) => tool.name)).toContain('skill_reference');
    expect(referenceResult).toEqual({ type: 'text', value: expect.stringContaining('account login -e <email>') });
  });

  it('keeps cached Skills and assignments while their root is missing, then reconciles a readable root', async () => {
    const { resources, root } = await setup();
    const skillId = localSkillId('workspace_personal', 'dino-account');
    expect((await resources.skills({} as Request, 'personal')).map((skill) => skill.name)).toContain('dino-account');
    const cached = db!.select().from(skills).where(eq(skills.id, skillId)).get()!;
    db!.insert(agents).values({ id: 'assigned-agent', workspaceId: 'workspace_personal', name: 'Assigned', responsibility: '', model: '' }).run();
    db!.insert(agentSkills).values({ agentId: 'assigned-agent', skillId }).run();
    db!.update(chatConfigurations).set({ skillIds: [skillId] }).run();

    process.env.WORKLITE_LOCAL_SKILLS_DIR = join(root!, 'does-not-exist');
    expect((await resources.skills({} as Request, 'personal')).map((skill) => skill.name)).toContain('dino-account');
    expect(db!.select().from(skills).where(eq(skills.id, skillId)).get()).toEqual(cached);
    expect(db!.select().from(agentSkills).all()).toEqual([{ agentId: 'assigned-agent', skillId }]);
    expect(db!.select().from(chatConfigurations).get()?.skillIds).toEqual([skillId]);

    // An empty, readable root does establish deletion; restoring it must still clean stale references.
    process.env.WORKLITE_LOCAL_SKILLS_DIR = root!;
    await rm(join(root!, 'dino-account'), { recursive: true });
    expect((await resources.skills({} as Request, 'personal')).map((skill) => skill.id)).not.toContain(skillId);
    expect(db!.select().from(agentSkills).all()).toEqual([]);
    expect(db!.select().from(chatConfigurations).get()?.skillIds).toEqual([]);
  });
  it('preserves a missing platform root across repeated syncs while updating the readable agents root', async () => {
    const { resources, root } = await setup();
    const skill = await resources.importSkill({} as Request, 'personal', { name: 'platform-check', files: [{ path: 'SKILL.md', content: '# Platform check' }] });
    const cached = db!.select().from(skills).where(eq(skills.id, skill.id)).get()!;
    const missing = join(root!, 'missing-platform');
    process.env.WORKLITE_PLATFORM_SKILLS_DIR = missing;
    await writeFile(join(root!, 'dino-account', 'references', 'commands.md'), 'Updated instructions');

    for (let pass = 0; pass < 2; pass++) {
      expect((await resources.skills({} as Request, 'personal')).map((item) => item.id)).toContain(skill.id);
      expect(db!.select().from(skills).where(eq(skills.id, skill.id)).get()).toEqual(cached);
      await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const readable = await resources.skill({} as Request, 'personal', localSkillId('workspace_personal', 'dino-account'));
    expect(readable.files.find((file) => file.path === 'references/commands.md')?.content).toBe('Updated instructions');
  });

  it('migrates the aggregate on disk, retains old snapshots and aliases, and installs modules idempotently', async () => {
    const { resources } = await setup();
    const legacyFiles = platformSkillPackageFiles();
    for (const file of legacyFiles) {
      const path = join(platformRoot!, 'worklite-platform', file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content);
    }
    const snapshot = { revision: 1, agent: { id: 'agt_system_helper_chat', providerId: null, model: '', systemPrompt: 'Chat' }, skills: [{ id: 'sk_worklite_platform', name: 'worklite-platform', instructions: 'Old captured instructions', files: legacyFiles }], mcpServers: [] };
    db!.insert(agentExecutions).values({ id: 'old-snapshot', workspaceId: 'workspace_personal', agentId: 'agt_system_helper_chat', status: 'completed', capabilitySnapshot: snapshot }).run();
    await resources.reconcileWorkspaceSkills('workspace_personal');
    expect(await readdir(join(platformRoot!, 'worklite-platform'))).toEqual(['SKILL.md']);
    for (const pkg of platformSkillPackages()) {
      const manifest = await readFile(join(platformRoot!, pkg.name, 'scripts/tools.json'), 'utf8');
      expect(manifest).toBe(pkg.files.find((file) => file.path === 'scripts/tools.json')!.content);
    }
    expect(db!.select().from(skills).all().filter((skill) => (WORKLITE_MODULE_SKILL_NAMES as readonly string[]).includes(skill.name))).toHaveLength(WORKLITE_MODULE_SKILL_NAMES.length);
    expect(db!.select().from(agentExecutions).get()!.capabilitySnapshot).toEqual(snapshot);
    expect(await resources.resolveSkillIds('workspace_personal', ['sk_worklite_platform'])).toEqual([localSkillId('workspace_personal', 'worklite-platform', 'platform')]);
    const agentManifestPath = join(platformRoot!, 'worklite-agents', 'scripts/tools.json');
    const before = await stat(agentManifestPath);
    await resources.reconcileWorkspaceSkills('workspace_personal');
    expect((await stat(agentManifestPath)).mtimeMs).toBe(before.mtimeMs);
    const visible = await resources.skills({} as Request, 'personal');
    expect(visible.some((skill) => (WORKLITE_MODULE_SKILL_NAMES as readonly string[]).includes(skill.name))).toBe(false);
  });

  it('keeps protected modules under user-root collisions and reserves module names and directories', async () => {
    const { resources, root } = await setup();
    await mkdir(join(root!, 'worklite-agents'), { recursive: true });
    await writeFile(join(root!, 'worklite-agents', 'SKILL.md'), '---\nname: worklite-agents\n---\nUser-defined instructions');
    await resources.reconcileWorkspaceSkills('workspace_personal');
    const platformId = localSkillId('workspace_personal', 'worklite-agents', 'platform');
    const protectedSkill = await resources.skill({} as Request, 'personal', platformId);
    expect(protectedSkill.files.some((file) => file.path === 'scripts/delete-agent.mjs')).toBe(true);
    expect(await readFile(join(root!, 'worklite-agents', 'SKILL.md'), 'utf8')).toContain('User-defined instructions');
    await expect(resources.createSkill({} as Request, 'personal', { name: 'worklite-agents', files: [{ path: 'SKILL.md', content: '# Module' }] })).rejects.toThrow('reserved');
    await expect(resources.createSkill({} as Request, 'personal', { name: 'worklite-terminal', files: [{ path: 'SKILL.md', content: '---\nname: misleading-name\n---\nInstructions' }] })).rejects.toThrow('reserved');
  });

});
