import { Module } from '@nestjs/common';
import { ProviderProxyController } from './provider-proxy.controller';
import { AntigravityAuthService } from './antigravity-auth.service';
import { GatewayController } from './gateway.controller';
import { GatewayService } from './gateway.service';

@Module({ controllers: [ProviderProxyController, GatewayController], providers: [GatewayService, AntigravityAuthService], exports: [GatewayService] })
export class ModelProvidersModule {}
