#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec "${ASR_VENV:-.venv}/bin/python" -m uvicorn server:app --workers 1 --host 127.0.0.1 --port "${ASR_PORT:-8788}"
