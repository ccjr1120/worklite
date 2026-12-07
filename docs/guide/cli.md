# CLI 连接与命令

## 登录、开始和恢复

在运行 WorkLite 的主机上可直接用 `worklite`。远程终端使用 `wlc`，先连到 WorkLite HTTPS 地址。

```sh
wlc login https://worklite.example
wlc status
wlc
wlc -c
wlc sessions --search 项目名
wlc -r <会话ID>
```

`wlc` 默认开新会话。`-c` 接续该服务地址下最近使用的 CLI 会话，`-r` 打开指定会话，`wlc logout` 退出远程登录。连接时会检查服务端发布的 CLI 版本，必要时更新本地客户端。

## 交互式命令

| 命令 | 操作 |
| --- | --- |
| `/new`、`/clear` | 开始新会话 |
| `/resume <会话 ID>` | 接续指定会话 |
| `/split`、`/unsplit` | 打开或收起下方的独立会话面板 |
| `/reload` | 重新加载客户端 |
| `/exit`、`exit` | 退出 |

输入 `/` 打开命令菜单，用方向键选择，Tab 补全，Enter 执行。分屏时按 F2 或点击切换焦点。回复期间可以提交后续消息，服务端按会话顺序处理。输入框为空时，Esc 先撤回最后一条排队消息供编辑。队列为空时停止本轮回复。

交互式终端会展示工具调用状态。窗口足够宽和高时，侧栏显示正在执行和最近结束的后台任务。

## 只问一次或输出 JSON

```sh
wlc -p "怎样恢复一个会话？"
wlc --json "列出 WorkLite 的后台任务状态"
wlc --plain
```

单次模式在本轮结束时退出。若本轮派发了后台任务，它返回受理回执。之后用会话和任务 ID 查询结果。需要线性终端输出时使用 `--plain`。
