export type ChatChannelConfigurationView = {
  id: 'wechat';
  updatedAt: string;
  wechat?: WechatConnectionView;
};

export type WechatLoginView = {
  id: string;
  status: 'pending' | 'scanned' | 'confirmed' | 'expired' | 'error';
  qrCodeUrl: string | null;
  error: string | null;
};

export type WechatConnectionView = {
  botId: string;
  hasToken: boolean;
  allowedUserId: string;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  lastError: string | null;
  login: WechatLoginView | null;
};

export type UpdateChatChannelRequest = {
  wechat?: { allowedUserId: string };
};
