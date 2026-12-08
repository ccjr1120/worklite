# 提供商与模型选择

## 给 Chat 选择模型

1. 在 Web「模型提供商」配置供应商、认证和模型。公开模型 ID 通常形如 `供应商名/模型名`。
2. 在主机的 `~/.worklite/agents/chat-agent/model.json` 填写公开模型 ID。单个值和字符串数组都支持。
3. 在 Chat 问「当前配置了哪些提供商和候选模型？Gateway 状态怎样？」核对读取结果。发一轮短问题，在[用量、请求记录与回放](/guide?section=records)检查实际请求。

```json
{
  "model": ["provider/primary", "provider/secondary"]
}
```

示例的两项需要换成界面中列出的公开 ID。顺序表示配置的候选优先级。请求实际使用的模型以 Gateway 记录为准。

## 配置 Coder 与子 Agent

Coder 主 Runtime 沿用 Chat 的模型列表。子 Agent 的 `AGENT.md` 可以单独写 `model`。native 子 Agent 使用指定模型或 Chat 模型配置；Codex 与 Claude 子 Agent 可使用自己的默认模型，或配置适合该引擎的模型。

外部引擎走 Gateway 时，Codex 需要 Responses 协议，Claude 走 Anthropic Messages 协议。出现不支持的模型或请求失败时，依次核对公开 ID、供应商协议、引擎和 Gateway 请求记录。
