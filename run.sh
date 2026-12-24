#!/usr/bin/env bash
# Запуск HomeWatcher. Все аргументы передаются в server.py:
#   ./run.sh --dir ~/Movies
#   ./run.sh --port 8090 --no-open
set -euo pipefail
cd "$(dirname "$0")"
exec python3 server.py "$@"
