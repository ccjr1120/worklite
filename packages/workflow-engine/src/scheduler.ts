import {
  type WorkflowDefinition,
  type WorkflowEdgeDefinition,
  workflowRerunAffectedNodeIds,
} from '@worklite/contracts';
import { readWorkflowOutputPath } from './workflow-values.ts';
import { resolveWorkflowNodeCapability } from './node-catalog.ts';

export type WorkflowScheduledInvocation = {
  nodeId: string;
  input: Record<string, unknown>;
};

export type WorkflowActiveInvocation = WorkflowScheduledInvocation & {
  nodeRunId: string;
  position: number;
};

export type WorkflowSchedulerState = {
  ready: WorkflowScheduledInvocation[];
  pendingInputs: Record<string, Record<string, unknown[]>>;
  /**
   * Join nodes buffer one queue per incoming edge, keyed by edge id, so
   * sibling outputs can be ordered deterministically by definition edge order.
   */
  joinBuffers?: Record<string, Record<string, unknown[]>>;
  edgeTraversals: Record<string, number>;
  latestOutputs: Record<string, unknown>;
  terminalOutputs: Record<string, unknown>;
  nextPosition: number;
  active?: WorkflowActiveInvocation;
};

export type WorkflowRerunHistoryEntry = {
  nodeId: string;
  input: unknown;
  position: number;
  status: string;
};

const VALUE_COMPARISON_OPERATORS = new Set([
  'equals',
  'notEquals',
  'greaterThan',
  'greaterThanOrEqual',
  'lessThan',
  'lessThanOrEqual',
]);

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((value, index) => deepEqual(value, right[index]));
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' || Array.isArray(left) || Array.isArray(right)) return false;
  const leftEntries = Object.entries(left);
  const rightRecord = right as Record<string, unknown>;
  return leftEntries.length === Object.keys(rightRecord).length && leftEntries.every(([key, value]) => Object.hasOwn(rightRecord, key) && deepEqual(value, rightRecord[key]));
}

type WorkflowOrderedComparisonOperator = 'greaterThan' | 'greaterThanOrEqual' | 'lessThan' | 'lessThanOrEqual';

function compareWorkflowOrderedValues(left: unknown, right: unknown, operator: WorkflowOrderedComparisonOperator): boolean {
  if (typeof left === 'number' && typeof right === 'number') {
    if (operator === 'greaterThan') return left > right;
    if (operator === 'greaterThanOrEqual') return left >= right;
    if (operator === 'lessThan') return left < right;
    return left <= right;
  }
  if (typeof left === 'string' && typeof right === 'string') {
    if (operator === 'greaterThan') return left > right;
    if (operator === 'greaterThanOrEqual') return left >= right;
    if (operator === 'lessThan') return left < right;
    return left <= right;
  }
  return false;
}

export function evaluateWorkflowEdgeCondition(edge: WorkflowEdgeDefinition, output: unknown): boolean {
  if (!edge.condition) return true;
  if (edge.condition.kind === 'fallback') return false;
  const resolved = readWorkflowOutputPath(output, edge.condition.path);
  switch (edge.condition.operator) {
    case 'exists':
      return resolved.exists;
    case 'notExists':
      return !resolved.exists;
    case 'truthy':
      return Boolean(resolved.value);
    case 'falsy':
      return !resolved.value;
    case 'equals':
      return deepEqual(resolved.value, edge.condition.value);
    case 'notEquals':
      return !deepEqual(resolved.value, edge.condition.value);
    case 'greaterThan':
      return compareWorkflowOrderedValues(resolved.value, edge.condition.value, 'greaterThan');
    case 'greaterThanOrEqual':
      return compareWorkflowOrderedValues(resolved.value, edge.condition.value, 'greaterThanOrEqual');
    case 'lessThan':
      return compareWorkflowOrderedValues(resolved.value, edge.condition.value, 'lessThan');
    case 'lessThanOrEqual':
      return compareWorkflowOrderedValues(resolved.value, edge.condition.value, 'lessThanOrEqual');
  }
}

export function validateWorkflowControlFlow(definition: WorkflowDefinition): void {
  const nodesById = new Set(definition.nodes.map((node) => node.id));
  const incoming = new Map(definition.nodes.map((node) => [node.id, 0]));
  const outgoing = new Map(definition.nodes.map((node) => [node.id, [] as string[]]));

  for (const edge of definition.edges) {
    if (!nodesById.has(edge.sourceNodeId) || !nodesById.has(edge.targetNodeId)) throw new Error('Workflow edge references an unavailable node.');
    if (edge.maxTraversals !== undefined) continue;
    incoming.set(edge.targetNodeId, (incoming.get(edge.targetNodeId) ?? 0) + 1);
    outgoing.get(edge.sourceNodeId)?.push(edge.targetNodeId);
  }

  const ready = definition.nodes.filter((node) => incoming.get(node.id) === 0).map((node) => node.id);
  let visited = 0;
  while (ready.length > 0) {
    const nodeId = ready.shift();
    if (!nodeId) break;
    visited += 1;
    for (const targetId of outgoing.get(nodeId) ?? []) {
      const remaining = (incoming.get(targetId) ?? 0) - 1;
      incoming.set(targetId, remaining);
      if (remaining === 0) ready.push(targetId);
    }
  }

  if (visited !== definition.nodes.length) throw new Error('Every workflow cycle must cross an edge with a maximum traversal count.');
}

function connectedInputPorts(definition: WorkflowDefinition, nodeId: string): Set<string> {
  return new Set(definition.edges.filter((edge) => edge.targetNodeId === nodeId).map((edge) => edge.targetPort));
}

function orderJoinValues(values: unknown[], config: unknown): unknown[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return values;
  const orderBy = (config as Record<string, unknown>).orderBy;
  if (!orderBy || typeof orderBy !== 'object' || Array.isArray(orderBy)) return values;
  const path = (orderBy as Record<string, unknown>).path;
  if (typeof path !== 'string' || !path.trim()) return values;
  const direction = (orderBy as Record<string, unknown>).direction === 'desc' ? -1 : 1;
  return values
    .map((value, index) => ({ value, index }))
    .sort((left, right) => {
      const leftValue = readWorkflowOutputPath(left.value, path);
      const rightValue = readWorkflowOutputPath(right.value, path);
      const leftKey = leftValue.exists ? leftValue.value : undefined;
      const rightKey = rightValue.exists ? rightValue.value : undefined;
      let comparison = 0;
      if (typeof leftKey === 'number' && typeof rightKey === 'number') comparison = leftKey - rightKey;
      else if (typeof leftKey === 'string' && typeof rightKey === 'string') comparison = leftKey.localeCompare(rightKey);
      else if (leftKey === undefined || leftKey === null) comparison = rightKey === undefined || rightKey === null ? 0 : 1;
      else comparison = rightKey === undefined || rightKey === null ? -1 : 0;
      if (comparison === 0) return left.index - right.index;
      return comparison * direction;
    })
    .map((entry) => entry.value);
}

function takeReadyJoinInput(definition: WorkflowDefinition, state: WorkflowSchedulerState, nodeId: string, config: unknown): Record<string, unknown> | undefined {
  const incoming = definition.edges.filter((edge) => edge.targetNodeId === nodeId);
  if (incoming.length === 0) return undefined;
  const buffers = state.joinBuffers?.[nodeId] ?? {};
  // An edge whose bounded budget is exhausted can no longer contribute, so it
  // must not block the barrier. Feedback edges should not target a join; the
  // API validation rejects that shape to keep the barrier forward-only.
  const eligible = incoming.filter((edge) => edge.maxTraversals === undefined
    || (state.edgeTraversals[edge.id] ?? 0) < edge.maxTraversals
    || (buffers[edge.id]?.length ?? 0) > 0);
  if (eligible.length === 0) return undefined;
  if (eligible.some((edge) => (buffers[edge.id]?.length ?? 0) === 0)) return undefined;
  const values = eligible.map((edge) => (buffers[edge.id] as unknown[]).shift());
  for (const edge of eligible) {
    if ((buffers[edge.id]?.length ?? 0) === 0) delete buffers[edge.id];
  }
  if (state.joinBuffers) {
    if (Object.keys(buffers).length === 0) delete state.joinBuffers[nodeId];
    else state.joinBuffers[nodeId] = buffers;
  }
  return { input: orderJoinValues(values, config) };
}

function takeReadyInput(definition: WorkflowDefinition, state: WorkflowSchedulerState, nodeId: string): Record<string, unknown> | undefined {
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  if (!node) return undefined;
  const capability = resolveWorkflowNodeCapability(node.type, node.typeVersion);
  if (!capability) throw new Error(`Node Type is not registered: ${node.type}@${node.typeVersion}`);
  if (capability.aggregation === 'join' && definition.edges.some((edge) => edge.targetNodeId === nodeId)) {
    return takeReadyJoinInput(definition, state, nodeId, node.config);
  }
  const connected = connectedInputPorts(definition, nodeId);
  const pending = state.pendingInputs[nodeId] ?? {};
  const connectedPorts = capability.inputs.filter((port) => connected.has(port.name));
  const requiredPorts = connectedPorts.filter((port) => port.required);
  if (requiredPorts.some((port) => (pending[port.name]?.length ?? 0) === 0)) return undefined;
  if (connectedPorts.length > 0 && requiredPorts.length === 0 && connectedPorts.every((port) => (pending[port.name]?.length ?? 0) === 0)) return undefined;

  const input: Record<string, unknown> = {};
  for (const port of connectedPorts) {
    const values = pending[port.name] ?? [];
    if (values.length === 0) continue;
    input[port.name] = port.multiple ? values.splice(0) : values.shift();
  }
  return input;
}

function enqueueReadyInvocations(definition: WorkflowDefinition, state: WorkflowSchedulerState, candidateNodeIds: ReadonlySet<string>): void {
  for (const node of definition.nodes) {
    if (!candidateNodeIds.has(node.id)) continue;
    while (true) {
      const input = takeReadyInput(definition, state, node.id);
      if (!input) break;
      state.ready.push({ nodeId: node.id, input });
    }
  }
}

export function createWorkflowSchedulerState(definition: WorkflowDefinition): WorkflowSchedulerState {
  const nodesWithUnboundedIncomingEdges = new Set(definition.edges.filter((edge) => edge.maxTraversals === undefined).map((edge) => edge.targetNodeId));
  const nodesWithConnectedRequiredInputs = new Set(definition.nodes.flatMap((node) => {
    const capability = resolveWorkflowNodeCapability(node.type, node.typeVersion);
    if (!capability) throw new Error(`Node Type is not registered: ${node.type}@${node.typeVersion}`);
    const connected = connectedInputPorts(definition, node.id);
    return capability.inputs.some((port) => port.required && connected.has(port.name)) ? [node.id] : [];
  }));
  return {
    ready: definition.nodes.filter((node) => !nodesWithUnboundedIncomingEdges.has(node.id) && !nodesWithConnectedRequiredInputs.has(node.id)).map((node) => ({ nodeId: node.id, input: {} })),
    pendingInputs: {},
    edgeTraversals: {},
    latestOutputs: {},
    terminalOutputs: {},
    nextPosition: 0,
  };
}

/**
 * Rebuild scheduler queues for a new target attempt. The caller activates the
 * target with targetInput after inserting its NodeRun.
 */
export function createWorkflowRerunState(
  definition: WorkflowDefinition,
  currentState: WorkflowSchedulerState,
  targetNodeId: string,
  _targetInput: Record<string, unknown>,
  history: readonly WorkflowRerunHistoryEntry[],
): { state: WorkflowSchedulerState; affectedNodeIds: string[] } {
  const affectedNodeIds = workflowRerunAffectedNodeIds(definition, targetNodeId);
  const affected = new Set(affectedNodeIds);
  const state = structuredClone(currentState);
  const active = state.active;

  state.ready = state.ready.filter((invocation) => !affected.has(invocation.nodeId));
  delete state.active;
  if (active && !affected.has(active.nodeId)) {
    state.ready.unshift({ nodeId: active.nodeId, input: active.input });
  }

  for (const nodeId of affected) {
    delete state.latestOutputs[nodeId];
    delete state.terminalOutputs[nodeId];
    delete state.pendingInputs[nodeId];
    if (state.joinBuffers) delete state.joinBuffers[nodeId];
  }
  for (const edge of definition.edges) {
    if (affected.has(edge.sourceNodeId)) delete state.edgeTraversals[edge.id];
  }

  const latestHistory = new Map<string, WorkflowRerunHistoryEntry>();
  for (const entry of history) {
    const previous = latestHistory.get(entry.nodeId);
    if (!previous || entry.position >= previous.position) latestHistory.set(entry.nodeId, entry);
  }

  for (const node of definition.nodes) {
    if (node.id === targetNodeId || !affected.has(node.id)) continue;
    const storedInput = latestHistory.get(node.id)?.input;
    if (!storedInput || typeof storedInput !== 'object' || Array.isArray(storedInput)) continue;
    const previousInput = storedInput as Record<string, unknown>;
    const capability = resolveWorkflowNodeCapability(node.type, node.typeVersion);
    if (!capability) throw new Error(`Node Type is not registered: ${node.type}@${node.typeVersion}`);
    const incoming = definition.edges.filter((edge) => edge.targetNodeId === node.id);

    if (capability.aggregation === 'join') {
      const values = previousInput.input;
      if (!Array.isArray(values)) continue;
      for (const [index, edge] of incoming.entries()) {
        if (affected.has(edge.sourceNodeId) || index >= values.length) continue;
        state.joinBuffers ??= {};
        const buffers = state.joinBuffers[node.id] ?? {};
        buffers[edge.id] = [structuredClone(values[index])];
        state.joinBuffers[node.id] = buffers;
      }
      continue;
    }

    for (const port of capability.inputs) {
      const incomingForPort = incoming.filter((edge) => edge.targetPort === port.name);
      if (incomingForPort.length === 0
        || incomingForPort.some((edge) => affected.has(edge.sourceNodeId))
        || !Object.hasOwn(previousInput, port.name)) continue;
      const value = previousInput[port.name];
      const values = port.multiple && Array.isArray(value)
        ? structuredClone(value)
        : [structuredClone(value)];
      if (values.length === 0) continue;
      const pending = state.pendingInputs[node.id] ?? {};
      pending[port.name] = values;
      state.pendingInputs[node.id] = pending;
    }
  }

  return { state, affectedNodeIds };
}

export function takeNextWorkflowInvocation(state: WorkflowSchedulerState): WorkflowScheduledInvocation | undefined {
  return state.ready.shift();
}

export function selectWorkflowEdges(definition: WorkflowDefinition, state: WorkflowSchedulerState, nodeId: string, output: unknown): WorkflowEdgeDefinition[] {
  const available = definition.edges.filter((edge) => edge.sourceNodeId === nodeId && (edge.maxTraversals === undefined || (state.edgeTraversals[edge.id] ?? 0) < edge.maxTraversals));
  const matched = available.filter((edge) => edge.condition?.kind !== 'fallback' && evaluateWorkflowEdgeCondition(edge, output));
  const exclusive = definition.nodes.find((node) => node.id === nodeId)?.type === 'worklite/branch';
  if (matched.length > 0) return exclusive ? matched.slice(0, 1) : matched;
  const fallback = available.filter((edge) => edge.condition?.kind === 'fallback');
  return exclusive ? fallback.slice(0, 1) : fallback;
}

export function commitWorkflowInvocation(definition: WorkflowDefinition, state: WorkflowSchedulerState, nodeId: string, output: unknown): WorkflowEdgeDefinition[] {
  const normalizedOutput = output === undefined ? null : output;
  const traversedEdges = selectWorkflowEdges(definition, state, nodeId, normalizedOutput);
  state.latestOutputs[nodeId] = normalizedOutput;
  if (traversedEdges.length === 0) state.terminalOutputs[nodeId] = normalizedOutput;
  else delete state.terminalOutputs[nodeId];

  const candidateNodeIds = new Set<string>();
  for (const edge of traversedEdges) {
    state.edgeTraversals[edge.id] = (state.edgeTraversals[edge.id] ?? 0) + 1;
    const target = definition.nodes.find((candidate) => candidate.id === edge.targetNodeId);
    const targetCapability = target ? resolveWorkflowNodeCapability(target.type, target.typeVersion) : undefined;
    if (targetCapability?.aggregation === 'join') {
      state.joinBuffers ??= {};
      const nodeBuffers = state.joinBuffers[edge.targetNodeId] ?? {};
      const values = nodeBuffers[edge.id] ?? [];
      values.push(normalizedOutput);
      nodeBuffers[edge.id] = values;
      state.joinBuffers[edge.targetNodeId] = nodeBuffers;
    } else {
      const nodeInputs = state.pendingInputs[edge.targetNodeId] ?? {};
      const values = nodeInputs[edge.targetPort] ?? [];
      values.push(normalizedOutput);
      nodeInputs[edge.targetPort] = values;
      state.pendingInputs[edge.targetNodeId] = nodeInputs;
    }
    candidateNodeIds.add(edge.targetNodeId);
  }
  enqueueReadyInvocations(definition, state, candidateNodeIds);
  return traversedEdges;
}

export function workflowRunResult(state: WorkflowSchedulerState): Record<string, unknown> {
  return { ...state.terminalOutputs };
}

export function workflowEdgeRequiresComparisonValue(operator: string): boolean {
  return VALUE_COMPARISON_OPERATORS.has(operator);
}
