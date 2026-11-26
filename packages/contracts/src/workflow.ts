import type { NodeErrorPolicy, RunStatus } from './common.ts';

export type WorkflowNodePosition = {
  x: number;
  y: number;
};

export type WorkflowNodeDefinition = {
  id: string;
  position: WorkflowNodePosition;
  type: string;
  typeVersion: string;
  config: unknown;
  errorPolicy: NodeErrorPolicy;
};

export type WorkflowEdgePredicateOperator =
  | 'equals'
  | 'notEquals'
  | 'truthy'
  | 'falsy'
  | 'exists'
  | 'notExists'
  | 'greaterThan'
  | 'greaterThanOrEqual'
  | 'lessThan'
  | 'lessThanOrEqual';

export type WorkflowEdgeCondition =
  | {
      kind: 'predicate';
      path: string;
      operator: WorkflowEdgePredicateOperator;
      value?: unknown;
    }
  | { kind: 'fallback' };

export type WorkflowEdgeDefinition = {
  id: string;
  sourceNodeId: string;
  sourcePort: string;
  targetNodeId: string;
  targetPort: string;
  condition?: WorkflowEdgeCondition;
  maxTraversals?: number;
};

export type WorkflowDefinition = {
  schemaVersion: number;
  input: { example?: unknown };
  defaults: { errorPolicy: NodeErrorPolicy };
  nodes: WorkflowNodeDefinition[];
  edges: WorkflowEdgeDefinition[];
};

/** Return the rerun target and every node reachable through its outgoing edges. */
export function workflowRerunAffectedNodeIds(definition: WorkflowDefinition, targetNodeId: string): string[] {
  const affected = new Set([targetNodeId]);
  const queue = [targetNodeId];
  for (let index = 0; index < queue.length; index += 1) {
    const sourceNodeId = queue[index]!;
    for (const edge of definition.edges) {
      if (edge.sourceNodeId !== sourceNodeId || affected.has(edge.targetNodeId)) continue;
      affected.add(edge.targetNodeId);
      queue.push(edge.targetNodeId);
    }
  }
  return [...affected];
}

export const WORKFLOW_RERUN_SIDE_EFFECT_NODE_TYPES = ['wechat-official-account/publish'] as const;

export function workflowNodeRequiresSideEffectConfirmation(nodeType: string): boolean {
  return (WORKFLOW_RERUN_SIDE_EFFECT_NODE_TYPES as readonly string[]).includes(nodeType);
}

export type WorkflowEditOperation =
  | { type: 'addNode'; node: WorkflowNodeDefinition; index: number }
  | { type: 'removeNode'; nodeId: string }
  | { type: 'updateNode'; nodeId: string; patch: Partial<Omit<WorkflowNodeDefinition, 'id'>> }
  | { type: 'moveNode'; nodeId: string; position: WorkflowNodePosition }
  | { type: 'addEdge'; edge: WorkflowEdgeDefinition }
  | { type: 'removeEdge'; edgeId: string }
  | { type: 'updateSettings'; input?: { example?: unknown }; defaults?: { errorPolicy: NodeErrorPolicy } };

export type WorkflowPlanNode = {
  key: string;
  type: string;
  typeVersion?: string;
  config: unknown;
  errorPolicy?: NodeErrorPolicy;
};

export type WorkflowPlanEdge = {
  source: string;
  target: string;
  sourcePort?: string;
  targetPort?: string;
  condition?: WorkflowEdgeCondition;
  maxTraversals?: number;
};

export type WorkflowPlan = {
  nodes: WorkflowPlanNode[];
  edges: WorkflowPlanEdge[];
  input?: { example?: unknown };
  defaults?: { errorPolicy: NodeErrorPolicy };
};

/**
 * One in-place edit of the current draft. Untouched nodes and edges keep their
 * ids, positions and configuration. `key` names a node added by this patch so
 * later patch entries can connect to it; it is only valid inside one patch.
 */
export type WorkflowPatchOperation =
  | {
      op: 'updateNode';
      nodeId: string;
      /** Replaces the whole node configuration. Mutually exclusive with configPatch. */
      config?: unknown;
      /** Shallow merge of top-level configuration keys; nested objects are replaced as a whole. */
      configPatch?: Record<string, unknown>;
      errorPolicy?: NodeErrorPolicy;
    }
  | {
      op: 'addNode';
      key: string;
      type: string;
      typeVersion?: string;
      config: unknown;
      errorPolicy?: NodeErrorPolicy;
      position?: WorkflowNodePosition;
    }
  | { op: 'removeNode'; nodeId: string }
  | {
      op: 'addEdge';
      /** An existing node id or a key added earlier in this patch. */
      source: string;
      /** An existing node id or a key added earlier in this patch. */
      target: string;
      sourcePort?: string;
      targetPort?: string;
      condition?: WorkflowEdgeCondition;
      maxTraversals?: number;
    }
  | { op: 'removeEdge'; edgeId: string }
  | { op: 'updateSettings'; input?: { example?: unknown }; defaults?: { errorPolicy: NodeErrorPolicy } };

export type WorkflowPatch = WorkflowPatchOperation[];

export type WorkflowDraftView = {
  id: string;
  workflowId: string;
  revisionId: string;
  definition: WorkflowDefinition;
  canUndo: boolean;
  canRedo: boolean;
  updatedAt: string;
};

export type WorkflowRevisionView = {
  id: string;
  workflowId: string;
  parentRevisionId: string | null;
  source: 'manual' | 'assistant' | 'migration';
  sourceInstruction: string | null;
  operations: WorkflowEditOperation[];
  createdAt: string;
};

export type WorkflowDashboardFieldType = 'text' | 'number' | 'boolean' | 'datetime' | 'url';

export type WorkflowDashboardField = {
  key: string;
  label: string;
  type: WorkflowDashboardFieldType;
};

export type WorkflowDashboardElement =
  | { kind: 'text'; text: string }
  | { kind: 'count'; label: string }
  | { kind: 'metric'; label: string; field: string; type: WorkflowDashboardFieldType }
  | { kind: 'list'; titleKey: string; fields: WorkflowDashboardField[] };

export type WorkflowDashboardLayout = {
  header: WorkflowDashboardElement[];
  main: WorkflowDashboardElement[];
  footer: WorkflowDashboardElement[];
};

export type WorkflowDashboardBinding = {
  nodeId: string;
  layout: WorkflowDashboardLayout;
};

export type WorkflowView = {
  id: string;
  workspaceSlug: string;
  latestVersionId: string | null;
  latestVersion: number | null;
  name: string;
  state: 'draft' | 'published';
  stepCount: number;
  dashboard: WorkflowDashboardBinding | null;
  lastRunStatus: RunStatus | null;
  lastRunAt: string | null;
  updatedAt: string;
};

export type WorkflowDetailView = WorkflowView & {
  draft: WorkflowDraftView;
};

export type HomeBoardCategoryView = {
  id: string;
  workspaceSlug: string;
  name: string;
  position: number;
  workflowIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type HomeBoardPreferencesView = {
  categories: HomeBoardCategoryView[];
};

export type CreateHomeBoardCategoryRequest = {
  name: string;
};

export type UpdateHomeBoardCategoryRequest = {
  name: string;
};

export type AssignHomeBoardRequest = {
  workflowId: string;
  categoryId: string | null;
};

export type ApplyWorkflowDraftOperationsRequest = {
  baseRevisionId: string;
  operations?: WorkflowEditOperation[];
  plan?: WorkflowPlan;
  /** In-place edits translated by the server; exactly one of operations, plan or patch is allowed. */
  patch?: WorkflowPatch;
  source?: 'manual' | 'assistant';
  sourceInstruction?: string;
};

export type ReplaceWorkflowDraftAgentModelsRequest = {
  baseRevisionId: string;
  fromModel: string;
  toModel: string;
  nodeIds?: string[];
  source?: 'manual' | 'assistant';
  sourceInstruction?: string;
};

export type CreateWorkflowRequest = {
  name: string;
  definition?: WorkflowDefinition;
};

export type PortableWorkflowSkillReference = {
  name: string;
};

export type PortableWorkflowMcpServerReference = {
  name: string;
};

export type PortableWorkflowNodeDefinition = Omit<WorkflowNodeDefinition, 'config'> & {
  config: Record<string, unknown> & {
    skills?: PortableWorkflowSkillReference[];
    mcpServers?: PortableWorkflowMcpServerReference[];
  };
};

export type PortableWorkflowDocument = {
  format: 'worklite.workflow';
  version: 1;
  workflow: {
    name: string;
    definition: Omit<WorkflowDefinition, 'nodes'> & { nodes: PortableWorkflowNodeDefinition[] };
  };
};

export type ImportWorkflowRequest = PortableWorkflowDocument;

export type WorkflowVersionView = {
  id: string;
  workflowId: string;
  version: number;
  schemaVersion: number;
  definition: WorkflowDefinition;
  sourceRevisionId: string | null;
  publishedAt: string;
  publishedBy: string;
};

export type WorkflowScheduleView = {
  id: string;
  workflowId: string;
  workflowName: string;
  workflowVersionId: string;
  workflowVersion: number;
  intervalSeconds: number;
  enabled: boolean;
  running: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastStatus: RunStatus | null;
  createdAt: string;
  updatedAt: string;
};
