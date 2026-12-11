#!/bin/sh
set -eu
cd "$(dirname "$0")"
if ! command -v uv >/dev/null 2>&1; then
  echo "Install uv first (https://docs.astral.sh/uv/getting-started/installation/)." >&2
  exit 1
fi
if ! command -v "${ASR_FFMPEG:-ffmpeg}" >/dev/null 2>&1; then
  echo "Install ffmpeg (brew install ffmpeg) or set ASR_FFMPEG to its executable." >&2
  exit 1
fi
uv venv --python 3.11 "${ASR_VENV:-.venv}"
uv pip sync --python "${ASR_VENV:-.venv}/bin/python" requirements.txt
