# WorkLite.app launcher (macOS)

Screen capture only works for processes inside the desktop (Aqua) launchd session.
Processes started over SSH run in the `Background` session and fail. `WorkLite.app`
opens the local WorkLite interface in a native window. Closing the window keeps the services running. Reopen the app from the Dock or run `worklite start` to show the window again. Quitting the app stops the services.

The bundle runs in Aqua and starts WorkLite with
`scripts/upgrade-runner.mjs start`, so every service inherits the session and
`current.json` stays consistent.

- Build/sign: `WORKLITE_ROOT=<main checkout> scripts/macos-launcher/build.sh` (installs `~/Applications/WorkLite.app`, bundle id `com.worklite.desktop`).
- Start/stop from anywhere (incl. SSH): `scripts/worklite-start.sh start|stop|restart|status`.
  `launchctl asuser` needs root, so non-root start goes through `~/Library/LaunchAgents/com.worklite.desktop.launch.plist`
  (`install-agent`; Aqua only, RunAtLoad, just `open -a`). The launcher is single-instance (`~/.worklite/launcher.lock`).
- Logs: `~/.worklite/logs/runtime.log` (runner output); service output is in `.data/deployment/runtime/deployments/*.log`.
- One-time manual step: System Settings → Privacy & Security → Screen Recording → add `~/Applications/WorkLite.app`, then quit and restart it (`worklite-start.sh restart`).
- Rebuilding the app changes its ad-hoc signature and revokes the permission; re-grant after a rebuild.
