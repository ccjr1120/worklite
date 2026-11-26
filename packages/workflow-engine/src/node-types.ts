export type JsonSchema = Readonly<Record<string, unknown>>;

// Every node may carry a short display label and a one-sentence description so
// editors and run views can show what a step does instead of only its type name.
export const WORKFLOW_NODE_LABEL_MAX_LENGTH = 40;

export const WORKFLOW_NODE_DESCRIPTION_MAX_LENGTH = 200;

export function withNodeIdentity(schema: JsonSchema): JsonSchema {
  const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
    ? schema.properties as Record<string, unknown>
    : {};
  return {
    ...schema,
    properties: {
      label: { type: 'string', minLength: 1, maxLength: WORKFLOW_NODE_LABEL_MAX_LENGTH },
      description: { type: 'string', minLength: 1, maxLength: WORKFLOW_NODE_DESCRIPTION_MAX_LENGTH },
      ...properties,
    },
  };
}

export type WorkflowPortDefinition = {
  name: string;
  required: boolean;
  dataType: string;
  multiple: boolean;
};

export type WorkflowNodeCapability = {
  id: string;
  version: string;
  name: string;
  purpose: string;
  inputs: WorkflowPortDefinition[];
  outputs: WorkflowPortDefinition[];
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  configSchema: JsonSchema;
  /**
   * A join node does not consume one FIFO queue per port. The scheduler holds
   * one value per incoming edge and only fires once every eligible edge has a
   * value, then emits those values as one ordered array.
   */
  aggregation?: 'join';
};

export type ArtifactRef = {
  id: string;
  format: string;
  name?: string;
};

export type NodeExecutionContext = {
  workspaceId: string;
  // The Workflow a node belongs to, so usage recorded against this node survives the
  // Run that produced it: Gateway statistics outlive Run records.
  workflowId: string;
  workflowRunId: string;
  workflowVersionId: string;
  nodeId: string;
  nodeRunId: string;
  pendingActionId: string;
  variables: Readonly<Record<string, unknown>>;
};

export type NodeExecutionRequest = {
  input: unknown;
  config: unknown;
  context: NodeExecutionContext;
  signal: AbortSignal;
};

export type CompletedNodeExecutionResult = {
  status?: 'completed';
  output: unknown;
  artifacts?: ArtifactRef[];
};

export type PendingNodeExecutionResult = {
  status: 'waiting_for_input';
  pendingAction: {
    id: string;
    type: 'wechat_login' | 'wechat_publish_confirmation';
    title: string;
    description: string;
    qrCode: string | null;
    expiresAt: Date | null;
    externalOperationId?: string;
  };
};

export type NodeExecutionResult = CompletedNodeExecutionResult | PendingNodeExecutionResult;

export type NodeTypeDefinition = {
  id: string;
  version: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  configSchema: JsonSchema;
  name?: string;
  purpose?: string;
  inputs?: WorkflowPortDefinition[];
  outputs?: WorkflowPortDefinition[];
  execute(request: NodeExecutionRequest): Promise<NodeExecutionResult>;
};

export type WorkflowPlugin = {
  id: string;
  version: string;
  register(registry: NodeTypeRegistry): void | (() => void);
};

export function mountWorkflowPlugin(registry: NodeTypeRegistry, plugin: WorkflowPlugin): () => void {
  return plugin.register(registry) ?? (() => undefined);
}

export class NodeTypeRegistry {
  private readonly definitions = new Map<string, NodeTypeDefinition>();

  register(definition: NodeTypeDefinition): () => void {
    const key = this.key(definition.id, definition.version);
    if (this.definitions.has(key)) throw new Error(`Node Type already registered: ${key}`);
    this.definitions.set(key, definition);
    return () => {
      if (this.definitions.get(key) === definition) this.definitions.delete(key);
    };
  }

  resolve(id: string, version: string): NodeTypeDefinition {
    const definition = this.definitions.get(this.key(id, version));
    if (!definition) throw new Error(`Node Type is not registered: ${id}@${version}`);
    return definition;
  }

  list(): NodeTypeDefinition[] {
    return [...this.definitions.values()].sort((left, right) => this.key(left.id, left.version).localeCompare(this.key(right.id, right.version)));
  }

  private key(id: string, version: string): string {
    return `${id}@${version}`;
  }
}
