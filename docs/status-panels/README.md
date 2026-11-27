# Status Panels

Status Panels 是只读的状态监控。每个面板由一个配置文件定义，WorkLite 后端按间隔向数据源取最新状态，归一化后通过 `GET /api/status-panels` 与 `GET /api/status-panels/:id` 提供。面板不创建 Chat 或 Agent 运行，也没有数据库表。

## 配置目录与加载

- 目录：`~/.worklite/status-panels`，可用 `WORKLITE_STATUS_PANELS_DIR` 覆盖（后端进程环境）。
- 一个文件一个面板，支持 `.yaml`、`.yml`、`.json`，单文件不超过 256 KB。示例见 `docs/status-panels/deploys.example.yaml`，示例不在配置目录内，复制后才会发起请求。
- 后端每个调度 tick（10 秒，与 Agent 定时任务共用定时器和运行时准入门，升级排空期间暂停）重新读取目录：新增、修改、删除立即生效，无需重启。修改过的面板会重置内存状态并重新取一次基线，期间不会通知。
- 无效文件被隔离：其他面板照常运行，原因出现在列表接口的 `invalid`（只含文件名与校验信息，不含配置值）。`id` 重复时后读取的文件无效。
- 刷新在后台执行，同一面板不会并发刷新，慢请求不阻塞 Agent 定时任务。单个条目失败只标记该条目的 `error`，保留上次数据。

## 配置字段

| 字段 | 说明 |
| --- | --- |
| `id`, `title` | 面板标识（小写字母、数字、`-`、`_`）与标题 |
| `refreshSeconds` | 刷新间隔，30–86400，默认 60 |
| `provider` | 提供方类型，当前内置 `github-actions` |
| `auth.tokenEnv` | 后端进程环境变量名；令牌只在后端读取，不写入日志与接口 |
| `layout` | `table` / `cards` / `timeline` / `metrics`（仅作为元数据返回） |
| `columns` | `field`、`label`、`display`（`text` / `badge` / `relativeTime` / `shortSha`）、可选 `link`（条目 `links` 中的名称）。省略时为名称、状态、更新时间 |
| `statusMap` | 原始状态/结论到 `success` / `failed` / `running` / `queued` / `unknown` 的覆盖 |
| `rules` | `when`（`status`，或 `field` + `equals`）、`highlight`（`success` / `info` / `warning` / `danger`）、`notify` |
| `items` | `id`、`title`、`source`（由 provider 校验） |

条目统一为 `{ id, title, status, timestamps, fields, links }`；列和规则可读取 `id`、`title`、`status`、`startedAt`、`updatedAt`、`completedAt` 与 provider 的 `fields`。命中的第一条带 `highlight` 的规则决定条目的 `highlight`。

## 通知

`notify: true` 的规则只在条目从“不匹配”转为“匹配”时发送一次 macOS 通知（复用 Host Notifications，见 `docs/host-notifications.md`）。持续匹配不重复，进程重启或配置修改后的首次刷新只记录基线，不通知。拉取失败的条目不改变匹配状态。状态只保存在内存，重启后面板先为 `pending`，再重建。

## github-actions

`source: { repo: owner/repo, workflow: deploy.yml, branch: main }`，读取该工作流在该分支的最新一次运行（[List workflow runs for a workflow](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow)）。

- 令牌：细粒度令牌仅需 Actions: read；公开仓库可不配置。请求带 10 秒超时，禁止重定向（避免令牌被转发），响应限 1 MB，`repo`、`workflow`、`branch` 经校验并编码后才拼入 URL。
- 状态：`queued/waiting/pending/requested` → `queued`；`in_progress` → `running`；`success` → `success`；`failure/timed_out/startup_failure` → `failed`；`cancelled/skipped/neutral/stale/action_required` 默认 `unknown`，可用 `statusMap` 覆盖（键是 GitHub 的 `status` 或 `conclusion`）。没有运行记录时为 `unknown`。
- 字段：`commitMessage`（首行）、`sha`、`runNumber`、`event`、`rawStatus`、`conclusion`；链接 `run`、`commit`（GitHub 域名内）。
- 时间：`startedAt` 为 `run_started_at`；GitHub 没有工作流完成时间字段，终态运行的 `completedAt` 取 `updated_at` 作为近似，运行中为空。
- 后续的 Deployments provider 需要 Deployments: read；当前未实现。

## 新增 provider

内置 provider 在 `apps/api/src/modules/status-panels/providers/`，实现 `StatusProvider`（`type`、`validateSource`、`fetchItem`）并加入 `providers/index.ts`。

无需改代码的方式：把 `.mjs` 文件放入 `<配置目录>/providers/`，默认导出同形状对象。插件以 API 进程权限执行，等同可信本地代码，只加载你自己放入的文件；类型不能与已注册的 provider 重名；插件仅在后端启动时加载，修改后需重启。插件通过 `context.token`、`context.statusMap`、`context.signal`、`context.fetch` 取数据，并返回 `{ status, timestamps, fields, links }`。

## 验证

```sh
pnpm exec vitest run apps/api/src/modules/status-panels apps/web/src/api/client.test.ts
```
