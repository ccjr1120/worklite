import { Module } from '@nestjs/common';
import { ProviderProxyController } from './provider-proxy.controller';
import { GatewayController } from './gateway.controller';
import { GatewayKeysService } from './gateway-keys.service';
import { GatewayService } from './gateway.service';
import { LocalClaudeProxyService } from './local-claude-proxy.service';

@Module({ controllers: [ProviderProxyController, GatewayController], providers: [GatewayService, GatewayKeysService, LocalClaudeProxyService], exports: [GatewayService, LocalClaudeProxyService] })
export class ModelProvidersModule {}
