import { ChatInvestigationService } from './chat-investigation.service';
import { ChatMessageChannelService } from './chat-message-channel.service';
import { ArtifactPreviewController } from './artifact-preview.controller';
import { ChatProgressReportsService } from './chat-progress-reports.service';
import { AgentHistoryService } from './agent-history.service';
import { AgentActionsController } from './agent-actions.controller';
import { AgentActionsService } from './agent-actions.service';
import { AgentSchedulesService } from './agent-schedules.service';
import { AgentCollaborationService } from './agent-collaboration.service';
import { AgentCapabilitiesService } from './agent-capabilities.service';
import { ModelProvidersModule } from '../model-providers/model-providers.module';
import { ArtifactsModule } from '../artifacts/artifacts.module';
import { forwardRef, Module } from '@nestjs/common';
import { WorkspaceModule } from '../teams/teams.module';
import { SkillsModule } from '../skills/skills.module';
import { CommandsModule } from '../commands/commands.module';
import { AntigravityService } from './antigravity.service';
import { AgentRuntimeService } from './agent-runtime.service';
import { AgentsController } from './agents.controller';
import { AgentsService } from './agents.service';
import { AgentExecutionsService } from './agent-executions.service';
import { McpRuntimeService } from './mcp-runtime.service';
import { BuiltinAgentToolsService } from './builtin-agent-tools.service';
import { IsolatedAgentInvocationService } from './isolated-agent-invocation.service';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { ConnectionsModule } from '../connections/connections.module';
import { ChatProjectTasksService } from './chat-project-tasks.service';
import { ChatMemoriesService } from './chat-memories.service';
import { CodexAppServerService } from './codex-app-server.service';
import { ClaudeCodeService } from './claude-code.service';
import { ProjectExecutorService } from './project-executor.service';
import { ChatAttachmentsService } from './chat-attachments.service';
import { ChatAttachmentsController } from './chat-attachments.controller';
import { ChatHostCommandService } from './chat-host-command.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { LocalProjectsModule } from '../local-projects/local-projects.module';

@Module({ imports: [LocalProjectsModule, ModelProvidersModule, ArtifactsModule, WorkspaceModule, SkillsModule, CommandsModule, McpServersModule, NotificationsModule, forwardRef(() => ConnectionsModule)], controllers: [ArtifactPreviewController, AgentActionsController, AgentsController, ChatAttachmentsController], providers: [ChatMessageChannelService, ChatInvestigationService, AgentActionsService, ChatProgressReportsService, AgentHistoryService, AgentCapabilitiesService, AgentSchedulesService, AgentCollaborationService, AgentRuntimeService, AgentsService, AgentExecutionsService, McpRuntimeService, BuiltinAgentToolsService, IsolatedAgentInvocationService, CodexAppServerService, ClaudeCodeService, AntigravityService, ProjectExecutorService, ChatProjectTasksService, ChatMemoriesService, ChatAttachmentsService, ChatHostCommandService], exports: [AgentRuntimeService, AgentsService, AgentExecutionsService, IsolatedAgentInvocationService, ProjectExecutorService, ChatProjectTasksService, ChatMemoriesService, ChatAttachmentsService] })
export class AgentsModule {}
