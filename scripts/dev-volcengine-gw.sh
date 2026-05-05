#!/usr/bin/env bash
# Minimal dev gateway for volcengine-only chat.
#
# Goal: bring up the dev webchat with only volcengine loaded and skip every
# unrelated subsystem (other 51 providers, channel sidecars, skills watchers,
# bonjour, codex live discovery, claude CLI bootstrap, etc).
#
# Usage:
#   scripts/dev-volcengine-gw.sh           # build + restart + tail log
#   scripts/dev-volcengine-gw.sh nobuild   # skip pnpm build
#   scripts/dev-volcengine-gw.sh fresh     # also wipe ~/.openclaw/agents/main/sessions
#
# Pre-reqs (run once after cloning or after major plugin changes):
#   pnpm install
#   pnpm build && node dist/entry.js plugins registry --refresh

set -euo pipefail

REPO_ROOT="/Users/bytedance/Documents/视频云/openclaw/openclaw"
PORT=18789
WORKSPACE_DIR="$HOME/.openclaw/workspace"
LOG_FILE="/tmp/openclaw-gw.log"
TOKEN=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.env.HOME+'/.openclaw/openclaw.json','utf8')).gateway?.auth?.token||'')")

cd "$REPO_ROOT"

if [[ "${1:-}" != "nobuild" && "${1:-}" != "fresh" ]]; then
  echo "→ pnpm build"
  pnpm build > /tmp/openclaw-build.log 2>&1
  echo "→ refresh plugin registry (pin to dist-runtime/extensions paths)"
  node dist/entry.js plugins registry --refresh
fi

if [[ "${1:-}" == "fresh" ]]; then
  echo "→ archiving old sessions"
  STAMP=$(date +%s)
  mkdir -p "$HOME/.openclaw/agents/main/sessions.backup-$STAMP"
  mv "$HOME"/.openclaw/agents/main/sessions/* "$HOME/.openclaw/agents/main/sessions.backup-$STAMP/" 2>/dev/null || true
fi

echo "→ killing any existing gateway on :$PORT"
PIDS=$(lsof -t -i:$PORT 2>/dev/null || true)
if [[ -n "$PIDS" ]]; then kill -9 $PIDS 2>/dev/null || true; sleep 1; fi

# Aggressively clear every kind of stale state a SIGKILL'd dev gateway leaves
# behind. Any of these alone can deadlock the next chat.send because
# pi-coding-agent / atomic-write helpers wait forever on stranded locks /
# half-written tmp files.
echo "→ clearing stale state (locks, tmp, gateway flock, wedged session)"
find "$HOME/.openclaw" -type f -name "*.jsonl.lock" -delete 2>/dev/null || true
find "$HOME/.openclaw" -type f -name "*.tmp" -delete 2>/dev/null || true
rm -f "$HOME/.openclaw/tmp/openclaw-501"/gateway.*.lock 2>/dev/null || true

mkdir -p "$WORKSPACE_DIR"
cd "$WORKSPACE_DIR"

echo "→ starting gateway (cwd=$WORKSPACE_DIR)"
OPENCLAW_DEBUG_INGRESS_TIMING=1 \
OPENCLAW_DISABLE_BONJOUR=1 \
OPENCLAW_DISABLE_CLAUDE_CLI_BOOTSTRAP=1 \
OPENCLAW_CODEX_DISCOVERY_LIVE=0 \
OPENCLAW_CATALOG_PROVIDERS_ALLOWLIST=volcengine,volcengine-plan,device-pair,memory-core,acpx,browser,bonjour,phone-control,talk-voice \
OPENCLAW_DEV_SKIP_PROVIDER_HOOKS=1 \
OPENCLAW_DEV_BACKGROUND_CATALOG_PREWARM=1 \
node "$REPO_ROOT/dist/entry.js" gateway run --port $PORT --bind loopback --force > "$LOG_FILE" 2>&1 &

GW_PID=$!
echo "→ gateway PID=$GW_PID, log=$LOG_FILE"
echo "→ waiting for HTTP ready…"
until curl -sf http://127.0.0.1:$PORT/ > /dev/null 2>&1; do sleep 2; done
echo "→ HTTP up. Catalog warming in background."

cat <<EOF

────────────────────────────────────────────────────────────
✓ Dev gateway running. Open in browser (incognito):

  http://127.0.0.1:$PORT/#token=$TOKEN

✓ Tail log:    tail -f $LOG_FILE | sed 's/\\x1b\\[[0-9;]*m//g'
✓ Stop:        kill $GW_PID
────────────────────────────────────────────────────────────
EOF
