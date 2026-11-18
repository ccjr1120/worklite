// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agents, agentExecutions, modelProviders, scheduledAgentTasks, createDb, initializeDatabase, type Database } from '@worklite/db';
import { AgentCollaborationService } from './agent-collaboration.service';
import { initializeAgentFiles } from './agent-file-store';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';
import { WorkspaceService } from '../teams/teams.service';
import { WorkspaceResourcesService } from '../teams/team-resources.service';

const workspace = 'workspace_personal';
const request = {} as Request;
const definition = { providerId: null, model: '', skillIds: [], mcpServerIds: [], name: 'Agent', responsibility: 'Work', systemPrompt: 'Use evidence', collaboration: { subAgentIds: [], capabilities: [], publicModels: ['provider/model'] } };
let db: Database;
let directory: string;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  db?.$client.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

async function setup() {
  mkdirSync('.data', { recursive: true });
  directory = mkdtempSync(resolve('.data/test-agent-rules-'));
  // This in-memory fixture must not inherit a host/Gateway test registry. Production
  // migration still honors PORTKEY_GATEWAY_DB_PATH; restore the ambient value after each test.
  vi.stubEnv('PORTKEY_GATEWAY_DB_PATH', undefined);
  db = createDb(':memory:');
  await initializeDatabase(db);
  const root = join(directory, 'agents');
  const catalog = initializeAgentFiles(db, root);
  const resources = { reconcileWorkspaceSkills: async () => {}, workflowMcpRuntimes: async () => [], resolveSkillIds: async (_workspace: string, ids: string[]) => ids };
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
  const service = new AgentsService(db, new WorkspaceService(db), resources as never);
  const lead = await service.create(request, 'personal', { ...definition, name: 'lead' });
  return { service, catalog, root, lead, resources };
}

async function assertLegacyProviderMigration() {
  const { service, catalog, root } = await setup();
  const agent = await service.create(request, 'personal', { ...definition, name: 'legacy' });
  const path = join(root, 'legacy', 'AGENT.md');
  writeFileSync(path, `---\nid: ${agent.id}\nname: legacy\nresponsibility: Work\nproviderId: codex-provider\nmodel: gpt-test\nruntime: {kind: native}\n---\n\nKeep the original instructions.`);
  catalog.refresh(workspace);
  const migrated = await service.get(request, 'personal', agent.id);
  expect(migrated).toMatchObject({ providerId: null, model: 'gpt-test', runtime: { kind: 'codex' }, systemPrompt: 'Keep the original instructions.' });
  expect(readFileSync(path, 'utf8')).not.toContain('codex-provider');
  initializeAgentFiles(db, root);
  expect((await service.get(request, 'personal', agent.id)).runtime?.kind).toBe('codex');
}

describe('Agent ownership and transactional package lifecycle', () => {
  it.each(['agt_c245b098-2306-491f-b780-1c06f280549e', 'agt_41ff4510f047af4743729f20cf1d15c4'])('deletes a scoped child with either historical id format: %s', async (id) => {
    const { service, catalog, lead } = await setup();
    const child = await service.create(request, 'personal', { ...definition, parentAgentId: lead.id });
    const path = join(catalog.get(child.id)!.directory, 'AGENT.md');
    writeFileSync(path, readFileSync(path, 'utf8').replace(child.id, id));
    catalog.refresh(workspace);
    expect((await service.get(request, 'personal', lead.id)).collaboration!.subAgentIds).toEqual([id]);
    await service.delete(request, 'personal', id, lead.id);
    expect((await service.get(request, 'personal', lead.id)).collaboration!.subAgentIds).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  it.each(['codex', 'claude'] as const)('publishes a %s package that remains discoverable after restart', async (kind) => {
    const { service, root } = await setup();
    const agent = await service.create(request, 'personal', { ...definition, name: kind, runtime: { kind, projectDirectory: directory } });
    const path = join(root, kind);
    expect(readFileSync(join(path, 'AGENT.md'), 'utf8')).toContain(`id: ${agent.id}`);
    expect(existsSync(join(path, 'tools'))).toBe(false);
    expect(existsSync(join(path, 'subagents'))).toBe(false);
    expect((await service.list(request, 'personal')).map((row) => row.id)).toContain(agent.id);
    expect((await service.get(request, 'personal', agent.id)).id).toBe(agent.id);
    initializeAgentFiles(db, root);
    expect((await service.get(request, 'personal', agent.id)).runtime).toMatchObject({ kind, projectDirectory: directory });
  });

  it('rewrites an existing file-backed Codex Provider reference without resurrecting it in SQL', async () => {
    await assertLegacyProviderMigration();
  });

  it('isolates file-backed migration from an ambient active Gateway Provider', async () => {
    mkdirSync('.data', { recursive: true });
    const ambientDirectory = mkdtempSync(resolve('.data/test-ambient-gateway-'));
    const gatewayPath = join(ambientDirectory, 'gateway.db');
    const gateway = createDb(gatewayPath);
    try {
      gateway.$client.exec("CREATE TABLE gateway_providers(id TEXT PRIMARY KEY, name TEXT, protocol TEXT); INSERT INTO gateway_providers VALUES ('codex-provider', 'codex', 'codex/responses')");
    } finally { gateway.$client.close(); }
    vi.stubEnv('PORTKEY_GATEWAY_DB_PATH', gatewayPath);
    try { await assertLegacyProviderMigration(); }
    finally { rmSync(ambientDirectory, { recursive: true, force: true }); }
  });

  it('keeps a restored active Codex Provider selection when importing the Agent file again', async () => {
    const { service, catalog, root } = await setup();
    db.insert(modelProviders).values({ id: 'codex-provider', workspaceId: workspace, name: 'codex', protocol: 'codex/responses', models: ['gpt-test'] }).run();
    const agent = await service.create(request, 'personal', { ...definition, name: 'proxy' });
    const path = join(root, 'proxy', 'AGENT.md');
    const content = `---\nid: ${agent.id}\nname: proxy\nresponsibility: Work\nproviderId: codex-provider\nmodel: gpt-test\nruntime: {kind: native}\ncollaboration: {publicModels: [codex/gpt-test], capabilities: []}\n---\n\nKeep using the reverse proxy.`;
    writeFileSync(path, content);
    catalog.refresh(workspace);
    initializeAgentFiles(db, root);
    const restored = await service.get(request, 'personal', agent.id);
    expect(restored).toMatchObject({ providerId: 'codex-provider', model: 'gpt-test', runtime: { kind: 'native' }, collaboration: { publicModels: ['codex/gpt-test'] } });
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  it('keeps engine-owned tool scripts available when migrating an adapter package', async () => {
    const { service, catalog, root } = await setup();
    const agent = await service.create(request, 'personal', { ...definition, name: 'codex', runtime: { kind: 'codex', projectDirectory: '' } });
    mkdirSync(join(root, 'codex/tools'));
    mkdirSync(join(root, 'codex/subagents'));
    initializeAgentFiles(db, root);
    expect((await service.get(request, 'personal', agent.id)).id).toBe(agent.id);
    writeFileSync(join(root, 'codex/tools/script.mjs'), 'console.log("unsupported private tool");');
    expect(() => catalog.refresh(workspace, root, false)).not.toThrow();
  });

  it('cascades a private subtree, disables its schedules, retains history and updates ownership across restart', async () => {
    const { service, catalog, root, lead } = await setup();
    const child = await service.create(request, 'personal', { ...definition, name: 'child', parentAgentId: lead.id });
    const grandchild = await service.create(request, 'personal', { ...definition, name: 'grandchild', parentAgentId: child.id });
    db.insert(agentExecutions).values({ id: 'history', workspaceId: workspace, agentId: grandchild.id, status: 'completed' }).run();
    db.insert(scheduledAgentTasks).values({ id: 'schedule', workspaceId: workspace, agentId: grandchild.id, label: 'Task', prompt: 'Work', intervalSeconds: 600 }).run();
    await service.delete(request, 'personal', child.id, lead.id);
    expect((await service.get(request, 'personal', lead.id)).collaboration!.subAgentIds).toEqual([]);
    expect(catalog.get(child.id)).toBeUndefined();
    expect(catalog.get(grandchild.id)).toBeUndefined();
    expect(db.select().from(scheduledAgentTasks).get()).toMatchObject({ enabled: false, running: false });
    expect(db.select().from(agentExecutions).get()!.id).toBe('history');
    initializeAgentFiles(db, root);
    expect((await service.list(request, 'personal')).map((row) => row.id)).toEqual([lead.id]);
    await expect(service.get(request, 'personal', child.id, lead.id)).rejects.toThrow('scope');
    await service.delete(request, 'personal', lead.id);
    expect(readdirSync(root)).toEqual([]);
  });

  it('deletes an owner with all descendants in one operation without promoting children', async () => {
    const { service, root, lead } = await setup();
    const child = await service.create(request, 'personal', { ...definition, parentAgentId: lead.id });
    await service.create(request, 'personal', { ...definition, parentAgentId: child.id });
    await service.delete(request, 'personal', lead.id);
    initializeAgentFiles(db, root);
    expect(await service.list(request, 'personal')).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
    expect(db.select().from(agents).where(eq(agents.id, child.id)).get()!.collaboration!.subAgentIds).toEqual([]);
  });

  it('checks active descendants before changing any files', async () => {
    const { service, root, lead } = await setup();
    const child = await service.create(request, 'personal', { ...definition, parentAgentId: lead.id });
    db.insert(agentExecutions).values({ id: 'active', workspaceId: workspace, agentId: child.id, status: 'running' }).run();
    await expect(service.delete(request, 'personal', lead.id)).rejects.toThrow('active');
    expect(existsSync(join(root, 'lead/AGENT.md'))).toBe(true);
    expect((await service.get(request, 'personal', lead.id)).subAgents![0]!.id).toBe(child.id);
  });

  it('does not let unrelated invalid packages block a scoped deletion or lose their files', async () => {
    const { service, root, lead } = await setup();
    const child = await service.create(request, 'personal', { ...definition, parentAgentId: lead.id });
    mkdirSync(join(root, 'broken'));
    const broken = join(root, 'broken/AGENT.md');
    writeFileSync(broken, '---\nid: [bad\n---\n');
    await service.delete(request, 'personal', child.id, lead.id);
    expect(readFileSync(broken, 'utf8')).toBe('---\nid: [bad\n---\n');
    expect((await service.get(request, 'personal', lead.id)).subAgents).toBeUndefined();
  });

  it('rolls deletion back if the database projection fails', async () => {
    const { service, catalog, lead } = await setup();
    const child = await service.create(request, 'personal', { ...definition, parentAgentId: lead.id });
    const path = catalog.get(child.id)!.directory;
    const refresh = catalog.refresh.bind(catalog);
    vi.spyOn(catalog, 'refresh').mockImplementation((...args) => {
      if (!existsSync(path)) throw new Error('Projection write failed');
      return refresh(...args);
    });
    await expect(service.delete(request, 'personal', child.id, lead.id)).rejects.toThrow('Projection write failed');
    expect(existsSync(join(path, 'AGENT.md'))).toBe(true);
    expect(db.select().from(agents).where(eq(agents.id, lead.id)).get()!.collaboration!.subAgentIds).toContain(child.id);
    expect(catalog.get(child.id)?.parentId).toBe(lead.id);
  });

  it('rolls back files, rows and in-memory entries when final-location validation fails', async () => {
    const { service, catalog, root, lead } = await setup();
    const before = readFileSync(join(root, 'lead/AGENT.md'), 'utf8');
    const refresh = catalog.refresh.bind(catalog);
    let strictReads = 0;
    vi.spyOn(catalog, 'refresh').mockImplementation((workspaceId, sourceRoot, project) => {
      if (sourceRoot === root && project === false && ++strictReads === 2) throw new Error('Final location could not be read');
      return refresh(workspaceId, sourceRoot, project);
    });
    await expect(service.create(request, 'personal', { ...definition, name: 'new' })).rejects.toThrow('Final location could not be read');
    expect(readdirSync(root)).toEqual(['lead']);
    expect(readdirSync(directory)).toEqual(['agents']);
    expect(readFileSync(join(root, 'lead/AGENT.md'), 'utf8')).toBe(before);
    expect(db.select().from(agents).where(eq(agents.kind, 'custom')).all().map((row) => row.id)).toEqual([lead.id]);
    expect(catalog.get(lead.id)?.directory).toBe(join(root, 'lead'));
  });

  it('rejects an invalid staged package without leaving a row or directory', async () => {
    const { service, root } = await setup();
    await expect(service.create(request, 'personal', { ...definition, name: 'bad', collaboration: { ...definition.collaboration, outputContract: [123] as never } })).rejects.toThrow('outputContract');
    expect(readdirSync(root)).toEqual(['lead']);
    expect(readdirSync(directory)).toEqual(['agents']);
    expect(db.select().from(agents).where(eq(agents.name, 'bad')).get()).toBeUndefined();
  });

  it('discovers a newly authored package by id without requiring a list request first', async () => {
    const { service, root } = await setup();
    mkdirSync(join(root, 'authored'));
    writeFileSync(join(root, 'authored/AGENT.md'), '---\nid: agt_authored\nname: authored\nruntime:\n  kind: codex\n---\nInstructions');
    expect((await service.get(request, 'personal', 'agt_authored')).name).toBe('authored');
  });

  it('hides private ids from global choices and enforces parent-scoped CRUD', async () => {
    const { service, lead, resources } = await setup();
    const child = await service.create(request, 'personal', { ...definition, name: 'private-child', parentAgentId: lead.id });
    const stranger = await service.create(request, 'personal', { ...definition, name: 'stranger' });
    const collaboration = new AgentCollaborationService(db, resources as never, {} as never, {} as never);
    expect(collaboration.list(workspace).map((row) => row.id)).toEqual([lead.id, stranger.id]);
    expect(JSON.stringify(await service.list(request, 'personal'))).not.toContain(child.id);
    const platform = new WorkspaceResourcesService(db, new WorkspaceService(db), {} as never, {} as never, {} as never);
    expect((await platform.resolveNavigation(request, 'personal', { target: `/agents/${lead.id}` })).target).toBe(`/agents/${lead.id}`);
    await expect(platform.resolveNavigation(request, 'personal', { target: `/agents/${child.id}` })).rejects.toThrow('Agent not found');
    const controller = new AgentsController(service, {} as never, {} as never);
    await expect(controller.get(request, child.id)).rejects.toThrow('scope');
    expect(() => controller.update(request, child.id, { parentAgentId: lead.id, name: 'leak' })).toThrow('PATCH /agents/:parentId');
    await expect(controller.delete(request, child.id)).rejects.toThrow('scope');
    await expect(controller.child(request, stranger.id, child.id)).rejects.toThrow('scope');
    expect((await controller.child(request, lead.id, child.id)).id).toBe(child.id);
    expect((await controller.updateChild(request, lead.id, child.id, { name: 'updated' })).name).toBe('updated');
    await controller.deleteChild(request, lead.id, child.id);
    expect((await controller.children(request, lead.id))).toEqual([]);
  });

  it('switches a file-backed coder Agent with private tools to antigravity under WAL skill sync without SQLITE_BUSY', async () => {
    mkdirSync('.data', { recursive: true });
    directory = mkdtempSync(resolve('.data/test-agent-wal-'));
    vi.stubEnv('PORTKEY_GATEWAY_DB_PATH', undefined);
    vi.stubEnv('WORKLITE_PLATFORM_SKILLS_DIR', join(directory, 'platform-skills'));
    vi.stubEnv('WORKLITE_LOCAL_SKILLS_DIR', join(directory, 'local-skills'));
    const dbPath = join(directory, 'worklite.db');
    db = createDb(dbPath);
    await initializeDatabase(db);
    const root = join(directory, 'agents');
    initializeAgentFiles(db, root);
    const workspaceService = new WorkspaceService(db);
    const resources = new WorkspaceResourcesService(db, workspaceService, {} as never, {} as never, {} as never);
    const service = new AgentsService(db, workspaceService, resources);

    const coder = await service.create(request, 'personal', {
      name: 'coder',
      responsibility: 'Top-level coding Agent',
      systemPrompt: 'Work in the requested projectDirectory.',
      providerId: null,
      model: '',
      skillIds: [],
      mcpServerIds: [],
      runtime: { kind: 'codex', projectDirectory: '' },
      collaboration: {
        subAgentIds: [],
        capabilities: [],
        publicModels: [],
        privateTools: [{
          name: 'agent_notify',
          description: 'Send webhook notifications.',
          inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: { action: { type: 'string' } } },
          handler: { kind: 'command', command: 'echo ok', workingDirectory: directory },
        }],
      },
    });

    // Reconcile once so platform skills and legacy mappings are already materialized, matching steady-state runtime.
    await resources.reconcileWorkspaceSkills(workspace);

    // Hold a concurrent write transaction on a second WAL connection (simulating the SQLite maintenance worker)
    // while reconcileWorkspaceSkills runs: steady-state skill sync must be read-only and must not fail with SQLITE_BUSY.
    const peer = createDb(dbPath);
    peer.$client.pragma('busy_timeout = 50');
    db.$client.pragma('busy_timeout = 50');
    try {
      peer.$client.exec('BEGIN IMMEDIATE');
      await expect(resources.reconcileWorkspaceSkills(workspace)).resolves.toBeUndefined();
      peer.$client.exec('COMMIT');

      // Also advance the WAL snapshot on the peer connection right before updating coder to antigravity.
      db.$client.pragma('busy_timeout = 5000');
      peer.$client.exec("UPDATE workspaces SET updated_at = unixepoch() WHERE id = 'workspace_personal'");

      const updated = await service.update(request, 'personal', coder.id, {
        runtime: { kind: 'antigravity', projectDirectory: '' },
        providerId: null,
        model: '',
        collaboration: {
          ...coder.collaboration!,
          publicModels: [],
        },
      });
      expect(updated.runtime).toEqual({ kind: 'antigravity', projectDirectory: '' });
      expect(updated.collaboration?.privateTools).toHaveLength(1);
      expect(readFileSync(join(root, 'coder', 'AGENT.md'), 'utf8')).toContain('kind: antigravity');
      expect(existsSync(join(root, 'coder', 'tools', 'agent_notify.yaml'))).toBe(true);
    } finally {
      if (peer.$client.inTransaction) peer.$client.exec('ROLLBACK');
      peer.$client.close();
    }

    const coderRow = db.select().from(agents).where(eq(agents.id, coder.id)).get()!;
    const collaboration = new AgentCollaborationService(db, resources, {} as never, {} as never);
    db.insert(agentExecutions).values({
      id: 'exec_bad_agy',
      workspaceId: workspace,
      agentId: coder.id,
      status: 'running',
      capabilitySnapshot: {
        revision: 1,
        agent: { ...coderRow, modelParameters: coderRow.modelParameters ?? undefined },
        skills: [],
        mcpServers: [],
        modelSelection: { providerId: 'prov_invalid', model: 'gateway/model', publicModels: ['gateway/model'], modelParameters: {} },
      },
    }).run();
    await expect(collaboration.run(
      workspace,
      'exec_bad_agy',
      coder.id,
      'Inspect',
      AbortSignal.timeout(5_000),
      undefined,
      directory,
    )).rejects.toThrow('Antigravity requires a local agy model ID');
  });
});
