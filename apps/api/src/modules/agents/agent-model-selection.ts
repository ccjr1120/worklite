import { NotFoundException } from '@nestjs/common';
import { agents, type Database, type StoredAgentModelSelection, type StoredChatCapabilities } from '@worklite/db';
import { and, eq } from 'drizzle-orm';
import { agentFiles } from './agent-file-store';

type Agent = Pick<StoredChatCapabilities['agent'], 'providerId' | 'model' | 'collaboration'> & {
  modelParameters?: StoredAgentModelSelection['modelParameters'] | null;
};

export function agentModelSelection(agent: Agent): StoredAgentModelSelection {
  return {
    providerId: agent.providerId,
    model: agent.model,
    modelParameters: agent.modelParameters ?? undefined,
    publicModels: agent.collaboration?.publicModels,
    modelParametersByModel: agent.collaboration?.modelParameters,
  };
}

export function currentAgentModelSelection(db: Database, workspaceId: string, agentId: string): StoredAgentModelSelection {
  const catalog = agentFiles(db);
  const agent = catalog
    ? catalog.refresh(workspaceId).find((entry) => entry.agent.id === agentId)?.agent
    : db.select({
      providerId: agents.providerId, model: agents.model, modelParameters: agents.modelParameters, collaboration: agents.collaboration,
    }).from(agents).where(and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId))).get();
  if (!agent) throw new NotFoundException('The current Agent model configuration is unavailable.');
  return agentModelSelection(agent);
}
