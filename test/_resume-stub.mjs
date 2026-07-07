// Fake `claude -p` for resume-driver tests. Records its argv to STUB_LOG,
// consumes its messages (no reply — the test drives each wake manually), and
// prints the result JSON with a fresh session_id like headless Claude does.
import { appendFileSync } from "node:fs";
import { identity, recv, register } from "../dist/bus.js";

const me = identity();
register(me);
recv(me);

const i = process.argv.indexOf("--resume");
const resumed = i >= 0 ? process.argv[i + 1] : null;
const emitted = `stub-${me.role}-${process.pid}`;
appendFileSync(
  process.env.STUB_LOG,
  JSON.stringify({ role: me.role, resumed, emitted }) + "\n",
);
process.stdout.write(JSON.stringify({ type: "result", session_id: emitted }));
