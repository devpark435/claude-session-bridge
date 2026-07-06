#!/usr/bin/env bash
# Resume-failure fallback: a stale stored session id fails to resume (exit 1),
# the spawner drops the id, rewinds, and the retry lands on a fresh spawn.
# Also asserts BRIDGE_ADMIN never reaches headless children.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="/tmp/bridge_rfail_$$"
export BRIDGE_ROOT="$WORK/bus"
export STUB_LOG="$WORK/stub.log"
export BRIDGE_ADMIN=1   # daemon env pollution — children must NOT inherit it
mkdir -p "$BRIDGE_ROOT/demo/.sessions"
LOG="$WORK/spawner.log"
CLI="node $DIR/dist/cli.js"
STUB="$DIR/test/_resume-fail-stub.mjs"

BRIDGE_PROJECT=demo BRIDGE_ROLE=frontend $CLI recv >/dev/null
BRIDGE_PROJECT=demo BRIDGE_ROLE=backend  $CLI recv >/dev/null

# pre-seed a stale-but-resumable record with a bogus id
cat > "$BRIDGE_ROOT/demo/.sessions/frontend.json" <<EOF
{ "sessionId": "bogus-dead-id", "cwd": "$WORK", "live": false, "updatedAt": $(node -e 'console.log(Date.now())') }
EOF

cat > "$BRIDGE_ROOT/spawner.config.json" <<EOF
{
  "enabled": true,
  "driver": "auto",
  "maxHops": 10,
  "rateLimitPerMinute": 60,
  "command": ["node", "$STUB"],
  "defaults": { "permissionMode": "acceptEdits" },
  "denyTools": ["Bash(git commit:*)"],
  "prompt": "test",
  "projects": { "demo": { "enabled": true, "roles": {
    "frontend": { "enabled": true, "cwd": "$WORK" }
  } } }
}
EOF

node "$DIR/dist/cli.js" spawner run >"$LOG" 2>&1 &
SPAWN_PID=$!
trap 'kill $SPAWN_PID 2>/dev/null; rm -rf "$WORK"' EXIT
for _ in $(seq 1 50); do grep -q "watching" "$LOG" && break; sleep 0.1; done

BRIDGE_PROJECT=demo BRIDGE_ROLE=backend $CLI send frontend "poke" >/dev/null
for _ in $(seq 1 100); do
  [ -f "$STUB_LOG" ] && [ "$(wc -l < "$STUB_LOG")" -ge 2 ] && break
  sleep 0.1
done
sleep 0.5
kill $SPAWN_PID 2>/dev/null; wait $SPAWN_PID 2>/dev/null

echo "===== spawner log ====="; cat "$LOG"
echo "===== stub log ====="; cat "$STUB_LOG" 2>/dev/null
echo "===== VERDICT ====="
node - "$STUB_LOG" "$BRIDGE_ROOT/demo/.sessions/frontend.json" <<'EOF'
const { readFileSync } = require("node:fs");
const [logPath, regPath] = process.argv.slice(2);
let rc = 0;
const fail = (m) => { console.log("FAIL: " + m); rc = 1; };
let calls = [], record = {};
try { calls = readFileSync(logPath, "utf8").trim().split("\n").map(JSON.parse); }
catch { fail("stub never ran"); }
try { record = JSON.parse(readFileSync(regPath, "utf8")); }
catch { fail("registry record missing"); }
if (calls.length !== 2) fail(`expected resume-then-spawn (2 calls), got ${calls.length}`);
if (calls[0] && calls[0].resumed !== "bogus-dead-id") fail("first call must attempt the stored id");
if (calls[1] && calls[1].resumed !== null) fail("retry must be a fresh spawn");
if (calls.some((c) => c.admin)) fail("BRIDGE_ADMIN leaked into a headless child");
if (calls[1] && record.sessionId !== calls[1].emitted) fail("registry must hold the fresh id");
if (rc === 0) console.log("RESULT: PASS — dead id dropped, spawn fallback ran, no admin leak.");
process.exit(rc);
EOF
