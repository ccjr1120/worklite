# Status Panels

Status Panel 是只读的状态监控，由 WorkLite 的定时调度器驱动。每个文件定义一个后台任务（`kind: status`），按间隔取数，再由 `GET /api/status-panels` 与 `GET /api/status-panels/:id` 返回快照和刷新状态。前端数据入口为 `api.statusPanels()` 和 `api.statusPanel(id)`。

Chat 可用 `run_bg_task` 创建面板。以下输入每 60 秒读取指定仓库最近一次工作流运行。回执包含面板 ID、间隔和快照路径。重复提交相同配置会复用面板，同 ID 的不同配置会返回冲突。

```json
{"kind":"status","mode":"new","intervalSeconds":60,"panel":{"id":"repo-actions","title":"GitHub Actions","items":[{"id":"latest","title":"最近运行","source":{"repo":"owner/repo"}}]}}
```

私有仓库可在 `panel` 里设 `useLocalGh: true`。后端优先使用 `WORKLITE_STATUS_GITHUB_TOKEN`，未配置时通过本机已登录的 GitHub CLI 读取。删除对应配置文件后，调度器会在下一次检查时移除该面板。

## 配置目录与加载

- 目录：`~/.worklite/status-panels`，可用 `WORKLITE_STATUS_PANELS_DIR` 覆盖（后端进程环境）。
- 一个文件一个面板，支持 `.yaml`、`.yml`、`.json`，单文件不超过 256 KB。复制 `docs/status-panels/deploys.example.yaml` 到配置目录，替换 `id`、`title` 和各条目的 `source`。占位仓库 `owner/repo` 的状态为 `unknown`。
- 后端每个调度 tick（10 秒，与 Agent 定时任务共用定时器和运行时准入门，升级排空期间暂停）重新读取目录：新增、修改、删除立即生效，无需重启。修改过的面板会重置内存状态并重新取一次基线，期间不会通知。
- 无效文件被隔离：其他面板照常运行，原因出现在列表接口的 `invalid`（只含文件名与校验信息，不含配置值）。`id` 重复时后读取的文件无效。
- 刷新在后台执行，同一面板最多有一次进行中的刷新。单个条目拉取失败时，状态变为 `unknown` 并附上 `error`，提交与时间等历史字段保留上次数据。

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

把每个条目的 `repo`、`workflow`、`branch` 改为真实仓库、工作流文件名、部署分支。省略 workflow 可读取整个仓库，省略 branch 可读取所有分支。可填写 event 和 status 筛选运行，例如用 push、success 查询指定发布流水线最近一次成功推送。[GitHub Actions Workflow Runs](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow)

- 私有仓库使用细粒度令牌，范围限定到被监控的仓库，权限为 Actions: read。将令牌放进 WorkLite API 进程环境，示例读取 `WORKLITE_STATUS_GITHUB_TOKEN`。公开仓库可省略 `auth`。请求带 10 秒超时，不跟随重定向，响应限 1 MB。
- 状态：`queued/waiting/pending/requested` → `queued`；`in_progress` → `running`；`success` → `success`；`failure/timed_out/startup_failure` → `failed`；`cancelled/skipped/neutral/stale/action_required` 默认 `unknown`，可用 `statusMap` 覆盖（键是 GitHub 的 `status` 或 `conclusion`）。没有运行记录时为 `unknown`。
- 字段：`commitMessage`（首行）、`sha`、`runNumber`、`event`、`rawStatus`、`conclusion`；链接 `run`、`commit`（GitHub 域名内）。
- 时间：`startedAt` 为 `run_started_at`；GitHub 没有工作流完成时间字段，终态运行的 `completedAt` 取 `updated_at` 作为近似，运行中为空。
- 后续的 Deployments provider 需要 Deployments: read；当前未实现。

## 新增 provider

内置 provider 在 `apps/api/src/modules/status-panels/providers/`，实现 `StatusProvider`（`type`、`validateSource`、`fetchItem`）并加入 `providers/index.ts`。

新增数据源时，在 `<配置目录>/providers/` 放入一个可信的 `.mjs` 文件，默认导出 `{ type, validateSource, fetchItem }`，然后重启 API。插件和内置 Provider 共用以下接口。插件以 API 进程权限执行，`type` 必须唯一。

- `validateSource(raw)` 校验并返回条目的数据源配置。
- `fetchItem({ id, title, source }, context)` 返回 `{ id, title, status, timestamps, fields, links }`，沿用传入的 `id` 和 `title`。通过 `context.fetch` 取数，遵循 `context.signal` 的取消信号。配置的 `context.statusMap` 可覆盖默认映射。令牌 `context.token` 用于请求鉴权。

## 验证

```sh
pnpm exec vitest run apps/api/src/modules/status-panels apps/web/src/api/client.test.ts
```
