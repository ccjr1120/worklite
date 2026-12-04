import { Module } from '@nestjs/common';
import { CommandsModule } from '../commands/commands.module';
import { McpServersModule } from '../mcp-servers/mcp-servers.module';
import { ClaudeEngine } from './claude-engine';
import { CodexEngine } from './codex-engine';
import { EnginesService } from './engines.service';

@Module({
  imports: [CommandsModule, McpServersModule],
  providers: [CodexEngine, ClaudeEngine, EnginesService],
  exports: [EnginesService],
})
export class EnginesModule {}
