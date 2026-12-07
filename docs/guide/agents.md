# Chat、Coder 与子 Agent

## Agent 怎样协作

| 角色 | 职责 |
| --- | --- |
| Chat | 接收 Web、CLI、微信消息，回答使用问题，收集项目请求并派发后台任务 |
| 代码助手 | 在独立的 WorkLite Agent Runtime 实例中编排一般项目任务，并汇总结果 |
| 小程序助手 | 编排微信小程序和小游戏的开发、状态查询与发布任务，并汇总结果 |
| 子 Agent | 执行所属 Agent 委派的工作，可配置自己的引擎、模型和技能 |

Runtime 管理 Agent 实例、提示词装配、工具、事件和运行生命周期。Agent Loop 是 Runtime 内部完成一次模型与工具交互的执行循环。后台任务 Agent 使用 WorkLite Runtime 并通过内置 Loop 调用 Gateway。它们和 Chat 共用 `chat-agent/model.json` 的模型候选顺序。

两个后台任务 Agent 各自通过 `run_sub_agent` 根据任务目标和角色说明选择执行者。需要依赖前置调查时，可以先调查再实现。每次 Codex 或 Claude 委派开启独立执行会话，子任务工作目录必须位于父任务目录内。

## 配置子 Agent

子 Agent 按所属 Agent 读取 `~/.worklite/agents/代码助手/subagents/` 或 `~/.worklite/agents/小程序助手/subagents/` 下的 `<名称>/AGENT.md`。小程序助手的 `operator` 使用其 Agent 目录下的状态查询和发布技能。示例

```markdown
---
description: 实现并验证代码改动
engine: codex
---
遵守父任务的目标和工作目录约束，回报改动与验证结果。
```

`engine` 可选 `native`、`codex` 或 `claude`。省略时使用 WorkLite 内置 Loop。`model` 可覆盖子 Agent 的模型，`skills` 指定技能名，`tools` 声明需要的文件工具。具体引擎与模型查[提供商与模型选择](/guide?section=models)。

要核对当前实例，问 Chat「Coder 主 Agent 用什么 Runtime？当前有哪些子 Agent？分别使用哪个引擎和模型？」。Chat 会读取本机 Agent 定义。
