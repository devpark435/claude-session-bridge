// Stub claude for the resume-failure path: a --resume run fails (exit 1, no
// JSON) like headless claude does for a deleted conversation; a fresh spawn
// succeeds and emits a session id. Also proves BRIDGE_ADMIN must not leak.
import { appendFileSync } from "node:fs";
import { identity, recv, register } from "../dist/bus.js";

const i = process.argv.indexOf("--resume");
const resumed = i >= 0 ? process.argv[i + 1] : null;
const admin = process.env.BRIDGE_ADMIN || null;

if (resumed) {
  appendFileSync(process.env.STUB_LOG, JSON.stringify({ resumed, admin }) + "\n");
  process.exit(1); // no result JSON — dead conversation
}
const me = identity();
register(me);
recv(me);
const emitted = `fresh-${process.pid}`;
appendFileSync(process.env.STUB_LOG, JSON.stringify({ resumed: null, admin, emitted }) + "\n");
process.stdout.write(JSON.stringify({ type: "result", session_id: emitted }));
