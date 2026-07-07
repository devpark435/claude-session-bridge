// Session registry: record CRUD semantics (Task 2 appends hook tests below).
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { getSessionRecord, updateSessionRecord, getSessionPane } from "../dist/bus.js";

// merge + updatedAt
updateSessionRecord("proj", "backend", { sessionId: "s1", cwd: "/tmp", live: true });
let r = getSessionRecord("proj", "backend");
assert.equal(r.sessionId, "s1");
assert.equal(r.cwd, "/tmp");
assert.equal(r.live, true);
assert.ok(r.updatedAt > 0);

// partial patch keeps other keys; null deletes
updateSessionRecord("proj", "backend", { live: false, tmuxPane: "%7" });
updateSessionRecord("proj", "backend", { tmuxPane: null });
r = getSessionRecord("proj", "backend");
assert.equal(r.live, false);
assert.equal(r.sessionId, "s1");
assert.ok(!("tmuxPane" in r));

// missing record -> null
assert.equal(getSessionRecord("proj", "nobody"), null);

// getSessionPane reads the record's tmuxPane
updateSessionRecord("proj", "backend", { tmuxPane: "%9" });
assert.equal(getSessionPane("proj", "backend"), "%9");

// hooks: start registers id+cwd+live, end marks not-live but keeps the id
const env = { ...process.env, BRIDGE_PROJECT: "proj", BRIDGE_ROLE: "web" };
const start = spawnSync("node", ["dist/hooks/session.js", "start"], {
  env,
  input: JSON.stringify({ session_id: "abc-123", cwd: "/work" }),
});
assert.equal(start.status, 0, String(start.stderr));
r = getSessionRecord("proj", "web");
assert.equal(r.sessionId, "abc-123");
assert.equal(r.cwd, "/work");
assert.equal(r.live, true);

const end = spawnSync("node", ["dist/hooks/session.js", "end"], { env, input: "{}" });
assert.equal(end.status, 0, String(end.stderr));
r = getSessionRecord("proj", "web");
assert.equal(r.live, false);
assert.equal(r.sessionId, "abc-123"); // the whole point: closed sessions stay resumable

// degraded start (no session_id in stdin) must NOT delete the stored sessionId
const degradedStart = spawnSync("node", ["dist/hooks/session.js", "start"], {
  env,
  input: "{}",
});
assert.equal(degradedStart.status, 0, String(degradedStart.stderr));
r = getSessionRecord("proj", "web");
assert.equal(r.sessionId, "abc-123");
assert.equal(r.live, true);

// non-bridged session: silent no-op
const noop = spawnSync("node", ["dist/hooks/session.js", "start"], {
  env: { ...process.env, BRIDGE_PROJECT: "", BRIDGE_ROLE: "" },
  input: "{}",
});
assert.equal(noop.status, 0);

console.log("registry-test: PASS");
