# WorkLite 本地语音识别

在 Apple Silicon Mac 上通过 MLX-Audio 运行 [Qwen3-ASR-1.7B 8bit](https://huggingface.co/mlx-community/Qwen3-ASR-1.7B-8bit)。模型自动识别语言，音频在 WorkLite 所在的 Mac 上处理。

## 安装与启动

安装 [uv](https://docs.astral.sh/uv/getting-started/installation/) 和 ffmpeg。有 Homebrew 时可运行 `brew install ffmpeg`。也可将 arm64 ffmpeg 可执行文件放在本地并设置 `ASR_FFMPEG`。在仓库根目录运行：

```sh
./services/asr/install.sh
./services/asr/.venv/bin/hf download mlx-community/Qwen3-ASR-1.7B-8bit
./services/asr/start.sh
```

安装脚本通过 uv 创建独立的 Python 3.11 环境并安装锁定依赖。可省略手动下载，服务首次启动会下载约 2.46 GB 的模型。Hugging Face 默认缓存到 `~/.cache/huggingface`，服务加载完模型后开始监听。

| 环境变量 | 默认值与用途 |
| --- | --- |
| `ASR_PORT` | `8788`。若端口被占用，换用空闲端口，并更新 WorkLite API 的地址。 |
| `ASR_VENV` | 服务目录下的 `.venv`。指定其他环境目录时，建议使用绝对路径。 |
| `ASR_FFMPEG` | `PATH` 上的 `ffmpeg`。可指定可执行文件的绝对路径。 |
| `HF_HOME` | Hugging Face 缓存目录，默认 `~/.cache/huggingface`。 |
| `HF_HUB_OFFLINE` | 模型下载完成后可设为 `1`，启动时直接读取本地缓存。 |
| `WORKLITE_ASR_URL` | `http://127.0.0.1:8788`。在 WorkLite API 进程环境中设置，使用自定义端口时同步修改。 |

## 接口与故障排查

服务仅监听 `127.0.0.1`。`GET /health` 在模型就绪后返回状态。`POST /transcribe` 接收 multipart 字段 `audio`，支持 WebM/Opus、WAV、M4A 等格式，每个文件最多 25 MiB 和 120 秒。服务将音频转换为 16 kHz 单声道 WAV，识别结束后清理临时文件。

```sh
curl -fsS http://127.0.0.1:8788/health
curl -fsS -F 'audio=@sample.webm' http://127.0.0.1:8788/transcribe
curl -fsS -F 'audio=@sample.webm' http://127.0.0.1:23391/api/asr/transcribe
```

- 下载停滞时可在下载命令前加 `HF_HUB_DISABLE_XET=1`，使用 Hugging Face 的 HTTP 下载，再启动服务。
- 转码失败时确认 ffmpeg 可执行，并检查录音文件能否正常播放。录音超过限制时分段录制。
- WorkLite 返回 503 时检查 `/health`、服务日志及 `WORKLITE_ASR_URL`。服务一次处理一段录音，忙时可重试。API 等待转写最多 120 秒。
- 浏览器无法录音时，请使用 HTTPS 或 localhost，检查站点的麦克风权限及系统音频输入设备。
