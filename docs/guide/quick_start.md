# 启动、登录与第一次对话

WorkLite 把对话、项目执行和模型接入放在同一个服务上。日常提问、查指南和看任务结果用 Chat。要调查或实现项目工作时，在 Chat 说明目标，由它派发给 Coder。

## 打开 WorkLite

1. 在服务主机上打开 `~/Applications/WorkLite.app`，或运行 `worklite start`。默认本机入口是 `http://127.0.0.1:23390/`。
2. 在另一台设备上访问管理员提供的 WorkLite HTTPS 地址，按页面提示登录。终端用户运行 `wlc login <HTTPS 地址>`，再运行 `wlc status` 检查连接。
3. 打开侧栏的「Chat」，新建对话并发送「我的 Coder 现在用什么 Runtime？有哪些子 Agent？」。Chat 应直接读取当前实例并回复。

## 刚装好时先选模型

在「模型提供商」配置供应商和模型。然后在主机的 `~/.worklite/agents/chat-agent/model.json` 选用一个可用的公开模型 ID，例如 `{"model":"<提供商>/<模型>"}`。这里的两段应换成模型提供商页面列出的真实值。想配置多个候选模型，按优先级写成数组。

如果页面能打开但 Chat 回复时提示未配置模型，依次检查模型列表、`model.json` 中的 ID 和 Gateway 状态。详见[提供商与模型选择](/guide?section=models)。

## 选择下一步

- 在浏览器工作，查看 [Web 与会话管理](/guide?section=channels)。
- 主要用终端，查看 [CLI 连接与命令](/guide?section=cli)。
- 要让 WorkLite 调查或实现项目，跟着[第一次派发项目任务](/guide?section=first_task)走一遍。
