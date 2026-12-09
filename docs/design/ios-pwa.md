# 设计：iOS 使用（PWA）

状态：草案，待确认。在 `group-chat.md` 五步完成后实施，作为第 6 步。

## 1. 目标

在 iPhone 上通过远程 HTTPS 入口使用 WorkLite 的群聊和运行面板。不做原生 App，把现有 Web 做成可"添加到主屏幕"的 PWA。

第一版范围：

| 包含 | 不包含 |
| --- | --- |
| 会话列表、群聊、@ 成员发消息、按成员停止 | 推送通知 |
| 运行面板（实时步骤） | 离线使用 |
| | 其他页面（模型提供商、日志、架构图等）的手机适配 |

## 2. 连接与登录

- 沿用 `scripts/remote-web.mjs` 的浏览器登录和会话 Cookie（`HttpOnly; Secure; SameSite=Strict`，有效期 400 天）。不新增令牌接口。
- iOS 主屏幕 Web App 与 Safari 不共享 Cookie，首次从主屏幕打开时需要在 App 内再登录一次，之后 400 天内有效。
- 登录页和 PWA 所需的静态文件（`manifest.webmanifest`、图标）必须在未登录时可访问，否则 iOS 拿不到图标和名称。`remote-web.mjs` 为这几个路径放行，其余路径仍需登录。

## 3. PWA 外壳

- `apps/web/public/manifest.webmanifest`：`name`、`short_name`（WorkLite）、`display: standalone`、`start_url: /chat`、`theme_color`、`background_color`、图标（沿用 `public/brand/` 下的 logo，补 192、512 尺寸）。
- `index.html`：引用 manifest；`viewport` 加 `viewport-fit=cover`；`apple-mobile-web-app-capable`、`apple-mobile-web-app-status-bar-style`、`apple-mobile-web-app-title`。
- 不加 Service Worker。第一版不做离线，加了反而会缓存旧版本前端，部署后需要额外的更新逻辑。

## 4. 手机布局（对话页）

桌面三栏在窄屏（`md` 以下）改为单栏：

- 顶部栏：会话标题，左侧按钮打开会话列表抽屉，右侧按钮打开运行面板抽屉。运行中的成员数显示在运行面板按钮上。
- 主体：群聊。输入框固定在底部，避开 Home 指示条（`env(safe-area-inset-bottom)`），软键盘弹出时不被遮挡（使用 `visualViewport` 或 `100dvh`）。
- @ 选择器在输入框上方弹出，点按选择成员。
- 点击某条 Agent 回复，打开运行面板抽屉并定位到对应运行。

这与 `group-chat.md` 5.3 中"窄屏运行面板折叠为抽屉"一致，第 4 步做窄屏时直接按本节实现，第 6 步只补 PWA 外壳和登录放行。

## 5. 实时连接

- 会话事件流（SSE）在 App 切到后台时会被 iOS 断开。回到前台（`visibilitychange`）时按最后序号重连，并重新拉取 `/runs` 补齐运行状态。这和现有断线重连逻辑相同，只需增加前台事件触发。

## 6. 验证

- 组件测试：窄屏布局、抽屉开关、@ 选择器点按。
- `remote-web` 测试：未登录可访问 manifest 和图标，其他路径仍返回登录页。
- 手动：本机无 iOS 模拟器运行时。需要你在 iPhone 上通过远程入口"添加到主屏幕"，检查登录、发消息、@、运行面板、切后台再回来。

## 7. 待确认

- **Q1** 只适配对话页，其他页面在手机上保持现状（可用但不针对手机排版），是否接受？
- **Q2** 远程入口当前的域名和证书 iPhone 是否信任？如果用的是私有 CA，需要先在 iPhone 上安装并信任该 CA 证书，否则 Safari 打不开。
