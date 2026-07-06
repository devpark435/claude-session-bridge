#!/usr/bin/env node
/**
 * SessionStart / SessionEnd hook — session registry.
 *
 * `node session.js start` records this session's id/cwd/pane as live.
 * `node session.js end` marks it not-live but KEEPS the session id — a closed
 * session is exactly what the resume driver wakes with full context.
 * No-ops silently outside bridged sessions (safe to install globally).
 */
import { maybeIdentity, updateSessionRecord } from "../bus.js";

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let d = "";
    process.stdin.on("data", (c) => (d += c));
    process.stdin.on("end", () => resolve(d));
    process.stdin.on("error", () => resolve(""));
    setTimeout(() => resolve(d), 2000).unref();
  });
}

async function main(): Promise<void> {
  const me = maybeIdentity();
  if (!me) return;

  if (process.argv[2] === "end") {
    updateSessionRecord(me.project, me.role, { live: false });
    return;
  }

  let input: { session_id?: string; cwd?: string } = {};
  try {
    input = JSON.parse(await readStdin());
  } catch {
    // malformed/absent stdin: still register liveness below
  }
  updateSessionRecord(me.project, me.role, {
    ...(input.session_id ? { sessionId: input.session_id } : {}),
    cwd: input.cwd || process.cwd(),
    tmuxPane: process.env.TMUX_PANE?.trim() || null,
    live: true,
  });
}

main()
  .catch(() => {})
  .then(() => process.exit(0));
