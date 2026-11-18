import { Module } from '@nestjs/common';
import { ProviderProxyController } from './provider-proxy.controller';
import { AntigravityAuthService } from './antigravity-auth.service';
import { PortkeyGatewayController } from './portkey-gateway.controller';
import { PortkeyGatewayService } from './portkey-gateway.service';

@Module({ controllers: [ProviderProxyController, PortkeyGatewayController], providers: [PortkeyGatewayService, AntigravityAuthService], exports: [PortkeyGatewayService] })
export class ModelProvidersModule {}
