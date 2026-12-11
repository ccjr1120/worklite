# Chat、Coder 与子 Agent

## Agent 怎样协作

| 角色 | 职责 |
| --- | --- |
| Chat | 群聊成员，接收 Web、微信消息，回答使用问题，需要时用 `mention_agent` 在群里 @ 代码助手或小程序助手 |
| 代码助手 | 群聊成员，在独立的 WorkLite Agent Runtime 实例中编排一般项目任务，在群里回复 |
| 小程序助手 | 群聊成员，编排微信小程序和小游戏的开发、状态查询与发布任务，在群里回复 |
| 读书导演 | 按书名调研、制作中文竖屏短片，并按群聊反馈修订成片 |
| 子 Agent | 执行所属 Agent 委派的工作，可配置自己的引擎、模型和技能 |

Runtime 管理 Agent 实例、提示词装配、工具、事件和运行生命周期。Agent Loop 是 Runtime 内部完成一次模型与工具交互的执行循环。代码助手和小程序助手使用 WorkLite Runtime 并通过内置 Loop 调用 Gateway。它们和 Chat 共用 `chat-agent/model.json` 的模型候选顺序。

两个成员各自通过 `run_sub_agent` 根据任务目标和角色说明选择执行者。需要依赖前置调查时，可以先调查再实现。长期记忆足以回答的查询直接回复，不再委派。每次 Codex 或 Claude 委派开启独立执行会话，子任务工作目录必须位于成员的工作目录内。成员怎样被 @、怎样排队和保留上下文，见[群聊成员与 @ 调用](/guide?section=group_chat)。

## 配置子 Agent

子 Agent 按所属 Agent 读取 `~/.worklite/agents/代码助手/subagents/` 或 `~/.worklite/agents/小程序助手/subagents/` 下的 `<名称>/AGENT.md`。小程序助手用 `developer` 开发调试，`registrar` 注册账号，`accounts` 管理邮箱，`status` 查询平台状态，`release` 配置后台并执行已授权的上传与发布。示例

```markdown
---
description: 实现并验证代码改动
engine: codex
---
遵守父任务的目标和工作目录约束，回报改动与验证结果。
```

`engine` 可选 `native`、`codex` 或 `claude`。省略时使用 WorkLite 内置 Loop。`model` 可覆盖子 Agent 的模型，`skills` 指定技能名，`tools` 声明需要的文件工具。具体引擎与模型查[提供商与模型选择](/guide?section=models)。

要核对当前实例，问 Chat「Coder 主 Agent 用什么 Runtime？当前有哪些子 Agent？分别使用哪个引擎和模型？」。Chat 会读取本机 Agent 定义。

## Agent 记忆

Chat、代码助手和小程序助手各自拥有一份独立记忆，分别保存在 `~/.worklite/agents/chat-agent/memory/memory.json`、`~/.worklite/agents/代码助手/memory/memory.json` 和 `~/.worklite/agents/小程序助手/memory/memory.json`。设置 `WORKLITE_AGENTS_DIR` 时改用该目录下的对应路径。三个文件互不可见。

每轮开始时 Agent 读取自己的记忆并注入指令。`remember_memory` 按 `key` 新增或更新条目，`forget_memory` 按 `key` 删除。记忆仅在获得值得长期保留的信息时写入；容量上限为 100 条，超出时先淘汰最旧的待确认条目。

子 Agent 不持有记忆，也不注册记忆工具；需要保留的结论由父 Agent 写入。记忆文件可直接编辑，下一轮生效。小程序平台查询结果作为缓存保存，超过 `staleAfterHours` 后注入时标注已过期；用户要求刷新时重新查询并覆盖同一 `key`。

## 制作读书短片

在群里发「@读书导演 《乡土中国》」，默认制作 2–3 分钟的中文竖屏 MP4。也可以指定切入角度、时长和风格。书名有歧义时补充作者。收到成片后，在同一会话发「第二段用书里的具体例子说明」或「把字幕放大」，导演会基于对应作品生成新版本。

researcher 通过 Codex 实时网页检索保存来源。producer 按版本保存稿件、原画与镜头清单，通过 edge-tts 将新旁白文本发给微软，固定使用晓晓普通话女声，以标准语速朗读。首次渲染会在会话工作目录准备 Python 虚拟环境并下载 Pillow、FFmpeg 与 ffprobe。成片通过音视频流检查和解码检查后以附件交付。作品位于读书导演包的 projects 目录，按会话隔离。

### 维护长期成片标准

在群里告诉读书导演「以后所有读书视频都……」，导演会更新自己包中的 `skills/book-video-style/SKILL.md` 并回复改动。各会话共享这份标准，下一次制作新片时直接生效。只想改一条片子时说「这条……」。希望新规则立即用于当前片子时说「以后都这样，这条也改」。

每个作品版本目录都会保存 `book-video-style.md` 快照。修改旧片默认沿用原版标准；说「按最新标准重做」即可改用当前 Skill。单片要求随该次制作传给制片执行者。
