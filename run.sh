#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
BUN="$(command -v bun || true)"
if [ -z "$BUN" ]; then
  echo "[rooms] Bun is required. Install: curl -fsSL https://bun.sh/install | bash" >&2
  exit 1
fi
exec "$BUN" run "$DIR/src/worker.ts"
