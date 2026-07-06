#!/usr/bin/env bash
# `up <role>`: launches the claude command with injected env in the role's cwd,
# and fills missing spawner-config fields from .bridge.json (existing win).
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="/tmp/bridge_up_$$"
mkdir -p "$WORK"
WORK="$(cd "$WORK" && pwd -P)"  # resolve symlinks (e.g., /tmp -> /private/tmp on macOS)
export BRIDGE_ROOT="$WORK/bus"
mkdir -p "$WORK/repo/web" "$BRIDGE_ROOT"
CLI="node $DIR/dist/cli.js"

# stub "claude": records env + cwd, exits 7 (exit-code passthrough check)
cat > "$WORK/fake-claude.mjs" <<'EOF'
import { writeFileSync } from "node:fs";
writeFileSync(process.env.UP_LOG, JSON.stringify({
  project: process.env.BRIDGE_PROJECT,
  role: process.env.BRIDGE_ROLE,
  admin: process.env.BRIDGE_ADMIN || null,
  cwd: process.cwd(),
}));
process.exit(7);
EOF
export BRIDGE_CLAUDE_CMD="node $WORK/fake-claude.mjs"
export UP_LOG="$WORK/up.log"

cat > "$WORK/repo/.bridge.json" <<EOF
{ "project": "shop", "roles": {
  "backend": { "cwd": ".", "model": "sonnet" },
  "web":     { "cwd": "./web" }
} }
EOF

# pre-existing spawner config value must be respected (not overwritten)
cat > "$BRIDGE_ROOT/spawner.config.json" <<EOF
{ "projects": { "shop": { "roles": { "backend": { "model": "opus" } } } } }
EOF

RC=0
fail() { echo "FAIL: $1"; RC=1; }

# launch backend from a nested dir (walk-up discovery)
( cd "$WORK/repo/web" && $CLI up backend --admin )
CODE=$?
[ "$CODE" -eq 7 ] || fail "exit code not passed through (got $CODE)"
node - "$UP_LOG" "$WORK/repo" <<'EOF'
const { readFileSync } = require("node:fs");
const [log, repo] = process.argv.slice(2);
const r = JSON.parse(readFileSync(log, "utf8"));
let rc = 0;
const fail = (m) => { console.log("FAIL: " + m); rc = 1; };
if (r.project !== "shop") fail("BRIDGE_PROJECT not injected");
if (r.role !== "backend") fail("BRIDGE_ROLE not injected");
if (r.admin !== "1") fail("--admin did not set BRIDGE_ADMIN");
if (r.cwd !== repo) fail(`cwd not the role dir (got ${r.cwd})`);
process.exit(rc);
EOF
[ $? -eq 0 ] || RC=1

# spawner config: cwd filled in, existing model kept
node - "$BRIDGE_ROOT/spawner.config.json" "$WORK/repo" <<'EOF'
const { readFileSync } = require("node:fs");
const [cfgPath, repo] = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
const rc0 = cfg.projects.shop.roles.backend;
let rc = 0;
const fail = (m) => { console.log("FAIL: " + m); rc = 1; };
if (rc0.cwd !== repo) fail("missing cwd was not filled from .bridge.json");
if (rc0.model !== "opus") fail("existing model was overwritten (must win)");
process.exit(rc);
EOF
[ $? -eq 0 ] || RC=1

# unknown role -> non-zero + role list
( cd "$WORK/repo" && $CLI up nope ) >"$WORK/err.out" 2>&1 && fail "unknown role must exit non-zero"
grep -q "backend" "$WORK/err.out" || fail "unknown-role message must list roles"

# no role, outside tmux -> prints per-role commands, exit 0
( cd "$WORK/repo" && env -u TMUX $CLI up ) >"$WORK/list.out" 2>&1 || fail "bare up must exit 0 outside tmux"
grep -q "up backend" "$WORK/list.out" || fail "bare up must list 'up backend'"
grep -q "up web" "$WORK/list.out" || fail "bare up must list 'up web'"

# unsafe role name (shell metacharacters) -> rejected before any launch
mkdir -p "$WORK/evil"
cat > "$WORK/evil/.bridge.json" <<EOF
{ "project": "evil", "roles": {
  "bad;rm": { "cwd": "." },
  "ok":     { "cwd": "." }
} }
EOF
( cd "$WORK/evil" && env -u TMUX $CLI up ) >"$WORK/evil.out" 2>&1 && fail "bare up with unsafe role must exit non-zero"
grep -q "unsafe role name" "$WORK/evil.out" || fail "bare up must report unsafe role name"
( cd "$WORK/evil" && $CLI up ok ) >"$WORK/evil2.out" 2>&1 && fail "role launch with unsafe sibling must exit non-zero"
grep -q "unsafe role name" "$WORK/evil2.out" || fail "role launch must report unsafe role name"

rm -rf "$WORK"
[ $RC -eq 0 ] && echo "RESULT: PASS — up injects env, fills config, lists roles."
exit $RC
