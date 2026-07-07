#!/usr/bin/env bash
# Resume-driver test: wake 1 spawns fresh and registers the returned session
# id; wake 2 resumes with that id; the registry holds the rotated id after.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="/tmp/bridge_resume_$$"
export BRIDGE_ROOT="$WORK/bus"
export STUB_LOG="$WORK/stub.log"
mkdir -p "$BRIDGE_ROOT"
LOG="$WORK/spawner.log"
CLI="node $DIR/dist/cli.js"
STUB="$DIR/test/_resume-stub.mjs"

BRIDGE_PROJECT=demo BRIDGE_ROLE=frontend $CLI recv >/dev/null
BRIDGE_PROJECT=demo BRIDGE_ROLE=backend  $CLI recv >/dev/null

cat > "$BRIDGE_ROOT/spawner.config.json" <<EOF
{
  "enabled": true,
  "driver": "auto",
  "maxHops": 10,
  "rateLimitPerMinute": 60,
  "cooldownSeconds": 0,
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

# wake 1: no record -> fresh spawn
BRIDGE_PROJECT=demo BRIDGE_ROLE=backend $CLI send frontend "first" >/dev/null
for _ in $(seq 1 80); do [ -s "$STUB_LOG" ] && break; sleep 0.1; done
sleep 0.5

# wake 2: record exists (live=false after headless exit) -> resume
BRIDGE_PROJECT=demo BRIDGE_ROLE=backend $CLI send frontend "second" >/dev/null
for _ in $(seq 1 80); do
  [ -f "$STUB_LOG" ] && [ "$(wc -l < "$STUB_LOG")" -ge 2 ] && break
  sleep 0.1
done
sleep 0.5

kill $SPAWN_PID 2>/dev/null; wait $SPAWN_PID 2>/dev/null

echo "===== spawner log ====="; cat "$LOG"
echo "===== stub log ====="; cat "$STUB_LOG" 2>/dev/null
echo "===== registry ====="; cat "$BRIDGE_ROOT/demo/.sessions/frontend.json" 2>/dev/null
echo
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
catch { fail("no registry record written"); }
if (calls.length !== 2) fail(`expected 2 wakes, got ${calls.length}`);
if (calls[0] && calls[0].resumed !== null) fail("first wake must not pass --resume");
if (calls[1] && calls[1].resumed !== calls[0].emitted)
  fail("second wake must resume with the id emitted by the first");
if (record.sessionId !== (calls[1] || {}).emitted)
  fail("registry must hold the latest rotated id");
if (record.live !== false) fail("headless exit must leave live=false");
if (rc === 0) console.log("RESULT: PASS — spawn→resume promotion and id rotation work.");
process.exit(rc);
EOF
