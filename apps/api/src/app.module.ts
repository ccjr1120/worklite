import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { HealthController } from './common/health.controller';
import { SettingsController } from './common/settings.controller';
import { DatabaseModule } from './infrastructure/database.module';
import { ModelProvidersModule } from './modules/model-providers/model-providers.module';
import { CommandsModule } from './modules/commands/commands.module';
import { ArchitectureModule } from './modules/architecture/architecture.module';
import { GuideController } from './modules/agent-packages/guide.controller';
import { ChatModelController } from './modules/agent-packages/chat-model.controller';
import { AsrModule } from './modules/asr/asr.module';
import { ChatModule } from './modules/chat/chat.module';
import { ConnectionsModule } from './modules/connections/connections.module';
import { UpgradesModule } from './modules/upgrades/upgrades.module';
import { ApiRequestLogsModule } from './modules/api-request-logs/api-request-logs.module';

@Module({
  imports: [
    // Managed releases receive configuration through their inherited process environment;
    // avoiding dotenv file discovery keeps API cutover startup independent of local files.
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: process.env.WORKLITE_MANAGED_GATEWAY === '1' }),
    DatabaseModule,
    ApiRequestLogsModule,
    UpgradesModule,
    CommandsModule,
    ArchitectureModule,
    ChatModule,
    AsrModule,
    ConnectionsModule,
    ModelProvidersModule,
  ],
  controllers: [HealthController, SettingsController, GuideController, ChatModelController],
})
export class AppModule {}
