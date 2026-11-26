import type { WorkflowDefinition, WorkflowEdgeDefinition, WorkflowNodeDefinition } from '@worklite/contracts';
import { asWorkflowRecord, readWorkflowOutputPath } from './workflow-values.ts';
import {
  commitWorkflowInvocation,
  createWorkflowSchedulerState,
  takeNextWorkflowInvocation,
  validateWorkflowControlFlow,
  type WorkflowScheduledInvocation,
} from './scheduler.ts';
import { resolveWorkflowNodeCapability } from './node-catalog.ts';

export type WorkflowSubgraphDefinition = {
  nodes: WorkflowNodeDefinition[];
  edges: WorkflowEdgeDefinition[];
};

export type WorkflowMapBinding = {
  nodeId: string;
  field: string;
  path: string;
};

export type WorkflowMapScope = {
  item: unknown;
  index: number;
  context: unknown;
};

export type WorkflowMapNodeRequest = {
  node: WorkflowNodeDefinition;
  input: Record<string, unknown>;
  config: unknown;
  item: unknown;
  index: number;
  context: unknown;
  signal: AbortSignal;
};

export type WorkflowMapNodeExecutor = (request: WorkflowMapNodeRequest) => Promise<unknown>;

export type ExecuteWorkflowMapRequest = {
  /** The value delivered to the map node's items port; itemsPath is applied here. */
  itemsValue: unknown;
  context: unknown;
  config: unknown;
  executeNode: WorkflowMapNodeExecutor;
  signal: AbortSignal;
  onElementError?: (error: Error, index: number, total: number) => void | Promise<void>;
};

function cloneWorkflowValue<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

function readWorkflowSubgraph(value: unknown): WorkflowSubgraphDefinition {
  const record = asWorkflowRecord(value);
  if (!record || !Array.isArray(record.nodes) || !Array.isArray(record.edges)) {
    throw new Error('Map config requires a subgraph containing nodes and edges.');
  }
  return { nodes: record.nodes as WorkflowNodeDefinition[], edges: record.edges as WorkflowEdgeDefinition[] };
}

function readWorkflowMapBindings(value: unknown): WorkflowMapBinding[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Map bindings must be an array.');
  return value.map((entry, index) => {
    const record = asWorkflowRecord(entry);
    if (!record
      || typeof record.nodeId !== 'string' || !record.nodeId.trim()
      || typeof record.field !== 'string' || !record.field.trim()
      || typeof record.path !== 'string' || !record.path.trim()) {
      throw new Error(`Map binding ${index} requires nodeId, field, and path strings.`);
    }
    return { nodeId: record.nodeId.trim(), field: record.field.trim(), path: record.path.trim() };
  });
}

function writeWorkflowConfigPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split('.').map((segment) => segment.trim()).filter(Boolean);
  if (segments.length === 0) throw new Error('Map binding field must be a non-empty path.');
  let current = target;
  for (const segment of segments.slice(0, -1)) {
    const existing = asWorkflowRecord(current[segment]);
    if (!existing) {
      const next: Record<string, unknown> = {};
      current[segment] = next;
      current = next;
    } else {
      current = existing;
    }
  }
  current[segments[segments.length - 1]] = cloneWorkflowValue(value);
}

function applyWorkflowMapBindings(config: unknown, bindings: WorkflowMapBinding[], nodeId: string, scope: WorkflowMapScope): unknown {
  const matching = bindings.filter((binding) => binding.nodeId === nodeId);
  if (matching.length === 0) return config;
  const base = asWorkflowRecord(config);
  const next: Record<string, unknown> = base ? structuredClone(base) : {};
  for (const binding of matching) {
    const located = readWorkflowOutputPath(scope, binding.path);
    if (!located.exists) throw new Error(`Map binding path "${binding.path}" does not exist for node "${nodeId}".`);
    writeWorkflowConfigPath(next, binding.field, located.value);
  }
  return next;
}

function throwIfWorkflowAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('Workflow execution was aborted.');
}

function injectWorkflowMapEntry(ready: WorkflowScheduledInvocation[], subgraph: WorkflowDefinition, scope: WorkflowMapScope, entryPort: string | undefined): void {
  const rootIds = new Set(subgraph.nodes.filter((node) => !subgraph.edges.some((edge) => edge.targetNodeId === node.id)).map((node) => node.id));
  for (const invocation of ready) {
    if (!rootIds.has(invocation.nodeId)) continue;
    const node = subgraph.nodes.find((candidate) => candidate.id === invocation.nodeId);
    if (!node) continue;
    const capability = resolveWorkflowNodeCapability(node.type, node.typeVersion);
    if (!capability) throw new Error(`Node Type is not registered: ${node.type}@${node.typeVersion}`);
    const port = entryPort ? capability.inputs.find((candidate) => candidate.name === entryPort) : capability.inputs[0];
    if (!port) throw new Error(entryPort
      ? `Map entry port "${entryPort}" does not exist on subgraph root "${node.id}".`
      : `Map subgraph root "${node.id}" has no input port to receive the current item.`);
    invocation.input[port.name] = port.dataType === 'string'
      ? (typeof scope.item === 'string' ? scope.item : JSON.stringify(scope.item))
      : { item: scope.item, index: scope.index, context: scope.context };
  }
}

async function executeWorkflowMapElement(params: {
  subgraph: WorkflowDefinition;
  scope: WorkflowMapScope;
  bindings: WorkflowMapBinding[];
  configuredOutputNodeId: string | undefined;
  entryPort: string | undefined;
  executeNode: WorkflowMapNodeExecutor;
  signal: AbortSignal;
}): Promise<unknown> {
  const { subgraph, scope, bindings, configuredOutputNodeId, entryPort, executeNode, signal } = params;
  const state = createWorkflowSchedulerState(subgraph);
  injectWorkflowMapEntry(state.ready, subgraph, scope, entryPort);

  let invocations = 0;
  while (state.ready.length > 0) {
    throwIfWorkflowAborted(signal);
    const invocation = takeNextWorkflowInvocation(state);
    if (!invocation) break;
    invocations += 1;
    if (invocations > 10000) throw new Error('Map subgraph exceeded the per-element invocation safety limit.');
    const node = subgraph.nodes.find((candidate) => candidate.id === invocation.nodeId);
    if (!node) throw new Error(`Map subgraph references an unavailable node: ${invocation.nodeId}`);
    const configuration = applyWorkflowMapBindings(node.config, bindings, node.id, scope);
    const attempts = node.errorPolicy === 'retry' ? 2 : 1;
    let output: unknown;
    let failure: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        output = await executeNode({
          node,
          input: invocation.input,
          config: configuration,
          item: scope.item,
          index: scope.index,
          context: scope.context,
          signal,
        });
        failure = undefined;
        break;
      } catch (error) {
        failure = error;
        throwIfWorkflowAborted(signal);
      }
    }
    if (failure !== undefined) throw failure instanceof Error ? failure : new Error(String(failure));
    commitWorkflowInvocation(subgraph, state, node.id, output);
  }

  const recordedTerminals = Object.keys(state.terminalOutputs);
  const outputNodeId = configuredOutputNodeId ?? (recordedTerminals.length === 1 ? recordedTerminals[0] : undefined);
  if (!outputNodeId) throw new Error('Map requires outputNodeId when the subgraph has multiple terminal nodes.');
  if (!subgraph.nodes.some((node) => node.id === outputNodeId)) throw new Error(`Map output node "${outputNodeId}" does not exist in the subgraph.`);
  if (!Object.hasOwn(state.terminalOutputs, outputNodeId)) throw new Error(`Map output node "${outputNodeId}" did not produce an output.`);
  return state.terminalOutputs[outputNodeId];
}

/**
 * Image-producing maps run up to three elements concurrently. Other maps stay
 * serial because their subgraphs may depend on ordered side effects. Each element
 * has isolated state, and outputs retain input order.
 */
export async function executeWorkflowMap(request: ExecuteWorkflowMapRequest): Promise<unknown[]> {
  const config = asWorkflowRecord(request.config);
  if (!config) throw new Error('Map node config must be an object.');
  const subgraph = readWorkflowSubgraph(config.subgraph);
  if (subgraph.nodes.length === 0) throw new Error('Map subgraph must contain at least one node.');
  const definition: WorkflowDefinition = {
    schemaVersion: 4,
    input: {},
    defaults: { errorPolicy: 'stop' },
    nodes: subgraph.nodes,
    edges: subgraph.edges,
  };
  validateWorkflowControlFlow(definition);

  const itemsPath = typeof config.itemsPath === 'string' ? config.itemsPath.trim() : '';
  let itemsValue = request.itemsValue;
  if (itemsPath) {
    const located = readWorkflowOutputPath(request.itemsValue, itemsPath);
    if (!located.exists) throw new Error(`Map items path "${itemsPath}" does not exist.`);
    itemsValue = located.value;
  }
  if (!Array.isArray(itemsValue)) throw new Error('Map requires a JSON array on the items port.');
  const items = itemsValue;
  const maxItems = typeof config.maxItems === 'number' && Number.isInteger(config.maxItems) && config.maxItems > 0 ? config.maxItems : undefined;
  if (maxItems !== undefined && items.length > maxItems) {
    throw new Error(`Map received ${items.length} items but maxItems is ${maxItems}.`);
  }
  const continueOnError = config.continueOnError === true;
  const bindings = readWorkflowMapBindings(config.bindings);
  const configuredOutputNodeId = typeof config.outputNodeId === 'string' && config.outputNodeId.trim() ? config.outputNodeId.trim() : undefined;
  const entryPort = typeof config.entryPort === 'string' && config.entryPort.trim() ? config.entryPort.trim() : undefined;
  // A node retry reuses its input, which cannot help when an upstream node produced a bad input
  // (an Agent's script that does not compile). When the subgraph opts into retries, a failed
  // element therefore runs once more from its first node so upstream output is regenerated.
  const elementAttempts = definition.nodes.some((node) => node.errorPolicy === 'retry') ? 2 : 1;
  // Only image-producing subgraphs opt in automatically, including existing published
  // workflows whose configuration predates parallel execution.
  const outputNode = configuredOutputNodeId
    ? definition.nodes.find((node) => node.id === configuredOutputNodeId)
    : definition.nodes.filter((node) => !definition.edges.some((edge) => edge.sourceNodeId === node.id)).length === 1
      ? definition.nodes.find((node) => !definition.edges.some((edge) => edge.sourceNodeId === node.id))
      : undefined;
  const imageOutput = outputNode && ['worklite/image', 'worklite/canvas-render', 'worklite/canvas-sticker'].includes(outputNode.type);
  const concurrency = imageOutput ? 3 : 1;
  const results: Array<{ value: unknown } | undefined> = new Array(items.length);
  const controller = new AbortController();
  const abort = () => controller.abort(request.signal.reason);
  if (request.signal.aborted) abort();
  else request.signal.addEventListener('abort', abort, { once: true });
  let cursor = 0;
  let failure: Error | undefined;

  async function worker(): Promise<void> {
    while (!controller.signal.aborted) {
      const index = cursor++;
      if (index >= items.length) return;
      const scope: WorkflowMapScope = {
        item: cloneWorkflowValue(items[index]),
        index,
        context: cloneWorkflowValue(request.context),
      };
      try {
        let output: unknown;
        for (let attempt = 0; ; attempt += 1) {
          try {
            output = await executeWorkflowMapElement({
              subgraph: definition,
              scope: { ...scope, item: cloneWorkflowValue(scope.item), context: cloneWorkflowValue(scope.context) },
              bindings,
              configuredOutputNodeId,
              entryPort,
              executeNode: request.executeNode,
              signal: controller.signal,
            });
            break;
          } catch (error) {
            if (controller.signal.aborted || attempt + 1 >= elementAttempts) throw error;
          }
        }
        results[index] = { value: output };
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!continueOnError) {
          const message = error instanceof Error ? error.message : String(error);
          failure = new Error(`Map element ${index} failed: ${message}`);
          controller.abort(failure);
          return;
        }
        try {
          await request.onElementError?.(error instanceof Error ? error : new Error(String(error)), index, items.length);
        } catch (callbackError) {
          failure = callbackError instanceof Error ? callbackError : new Error(String(callbackError));
          controller.abort(failure);
          return;
        }
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
    if (request.signal.aborted) throwIfWorkflowAborted(request.signal);
    if (failure) throw failure;
    return results.flatMap((entry) => entry ? [entry.value] : []);
  } finally {
    request.signal.removeEventListener('abort', abort);
  }
}
