# 模型提供商测试参数

在「模型提供商」的测试对话框可设置推理强度、服务档位与额外 JSON 参数。参数仅用于当前测试请求。

| 协议 | 推理参数 | 服务档位 |
| --- | --- | --- |
| OpenAI Responses | `reasoning.effort` | `service_tier` |
| OpenAI Chat Completions | `reasoning_effort` | `service_tier` |
| Anthropic Messages | `output_config.effort` | `speed` |

额外 JSON 参数须符合所选协议。模型、消息、工具和流式传输由 WorkLite 生成。
