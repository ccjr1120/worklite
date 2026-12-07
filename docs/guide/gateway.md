# 账号池与第三方 API

## 通过账号池授权

打开「模型提供商 → 账号池」，选择要接入的订阅并完成授权。Codex 和 Antigravity 授权后，其公开模型分别带有 `codex/` 与 `antigravity/` 前缀。回到模型列表确认可用项，再在 Chat 模型配置或子 Agent 配置中引用。

授权失败时核对账号池状态。虚拟模型名和真实公开 ID 以实例中列出的值为准。

## 给第三方客户端接入远程 Gateway

1. 在模型提供商页面创建 Gateway API Key，并保存到使用它的本地客户端。
2. Base URL 填 WorkLite HTTPS 地址加 `/api/gateway/v1`。例如 `https://worklite.example/api/gateway/v1`。
3. 通过 `GET /models` 检查可用模型。实际请求使用该公开模型 ID 和已生成的密钥。

```sh
curl -H "Authorization: Bearer $WORKLITE_GATEWAY_API_KEY" \
  https://worklite.example/api/gateway/v1/models
```

在执行命令的环境中设置 `WORKLITE_GATEWAY_API_KEY`，并替换示例主机名。使用私有 CA 的服务需要先让客户端信任该 CA。远程入口和 Gateway 连接分开排查，见[远程连接与 HTTPS](/guide?section=remote_access)。
