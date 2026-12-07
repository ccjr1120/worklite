# 启动、部署与重启

本页用于管理运行 WorkLite 的主机。只使用已有服务时看[启动、登录与第一次对话](/guide?section=quick_start)。

## macOS 日常启动

通过 `~/Applications/WorkLite.app` 启动。如果主机已安装命令，也可执行：

```sh
worklite start
worklite status
```

首次安装 Launcher 时，在主仓库运行 `scripts/macos-launcher/build.sh`。默认 Web 入口是 `http://127.0.0.1:23390/`。项目目录和 `.data/deployment` 保留在原位置。

## 从仓库部署

在准备部署的仓库上确认分支、工作区状态和目标提交。按当前仓库的 Node.js、pnpm 与系统依赖要求准备环境。运行：

```sh
pnpm deploy:local
worklite restart
worklite status
```

部署会安装依赖和随包搜索程序，构建 CLI、Gateway、API 与 Web，再启动已构建的服务。`worklite restart` 启动最后一次成功部署的版本。需要上线新代码时先构建部署。

在重启前确认有没有需要保留的后台任务。验证时可查主机 `/api/health` 和运行版本、试开一个短对话，确认远程 HTTPS 和登录响应符合预期。查看部署日志中第一个失败步骤，以定位构建、端口占用或服务启动问题。
