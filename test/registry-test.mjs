// Session registry: record CRUD semantics (Task 2 appends hook tests below).
import assert from "node:assert";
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

console.log("registry-test: PASS");
