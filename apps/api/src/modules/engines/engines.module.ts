import { Module } from '@nestjs/common';
import { CommandsModule } from '../commands/commands.module';
import { McpClientService } from './mcp-client.service';
import { ClaudeEngine } from './claude-engine';
import { CodexEngine } from './codex-engine';
import { EnginesService } from './engines.service';

@Module({
  imports: [CommandsModule],
  providers: [McpClientService, CodexEngine, ClaudeEngine, EnginesService],
  exports: [EnginesService],
})
export class EnginesModule {}
