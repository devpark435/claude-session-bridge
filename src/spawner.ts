/**
 * Event spawner daemon.
 *
 * Watches the bus. When a sibling delivers new messages to a role's inbox, it
 * WAKES that role so it acts on them — enabling automatic backend<->frontend
 * ping-pong. Four drivers:
 *
 *  - "tmux": drive the role's LIVE interactive session via
 *    `tmux send-keys`. Orchestrates already-open sessions and does NOT use
 *    `claude -p`. The session's recv hook injects the new messages on that turn.
 *  - "spawn": launch a fresh headless `claude -p` per event.
 *  - "resume": headless `claude -p --resume` using the role's stored session
 *    id (falls back to a fresh spawn when no id is on record).
 *  - "auto" (default): live tmux pane -> tmux nudge; else a stored session id
 *    -> headless resume; else fresh spawn, whose new session id is stored so
 *    the NEXT wake resumes.
 *
 * Safety:
 *  - loop guard: a per-project chain counter caps consecutive auto-wakes
 *    (config.maxHops), resetting after config.idleResetSeconds of quiet. Works
 *    for both drivers (the live session can't carry the hop counter).
 *  - rate limit: at most config.rateLimitPerMinute wakes per (project, role).
 *  - sensitive roles (infra/qa) never auto-wake unless explicitly enabled.
 *  - no auto-commit: spawn driver passes config.denyTools as --disallowed-tools;
 *    for the tmux driver install the block-git PreToolUse hook (see README).
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  busRoot,
  forgetSessionPane,
  getCursor,
  getSessionPane,
  getSessionRecord,
  inboxMessages,
  setCursor,
  updateSessionRecord,
} from "./bus.js";
import { loadConfig, resolveRole, type SpawnerConfig } from "./config.js";

const distDir = dirname(fileURLToPath(import.meta.url));
const serverPath = join(distDir, "server.js");
const recvHookPath = join(distDir, "hooks", "recv.js");

function log(msg: string): void {
  process.stdout.write(`[spawner] ${msg}\n`);
}

/** --mcp-config and --settings files for the spawn driver's `claude -p`. */
function ensureLaunchFiles(): { mcp: string; settings: string } {
  const dir = join(busRoot(), ".spawner");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const mcp = join(dir, "mcp.json");
  const settings = join(dir, "settings.json");
  writeFileSync(
    mcp,
    JSON.stringify(
      { mcpServers: { "session-bridge": { command: "node", args: [serverPath] } } },
      null,
      2,
    ),
  );
  writeFileSync(
    settings,
    JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: `node ${recvHookPath}` }] },
          ],
        },
      },
      null,
      2,
    ),
  );
  return { mcp, settings };
}

const spawnerCursorName = (role: string) => `__spawner__${role}`;

interface State {
  active: Set<string>; // spawn driver: role currently running
  pending: Set<string>; // grew while active; re-check on completion
  rate: Map<string, number[]>; // key -> recent wake timestamps (ms)
  chain: Map<string, { depth: number; last: number }>; // per-project loop counter
  lastNudge: Map<string, number>; // tmux: key -> last nudge ts (cooldown)
}

function rateOk(state: State, key: string, cfg: SpawnerConfig): boolean {
  const now = Date.now();
  const win = (state.rate.get(key) || []).filter((t) => now - t < 60_000);
  state.rate.set(key, win);
  return win.length < cfg.rateLimitPerMinute;
}

function recordWake(state: State, key: string, project: string): void {
  const now = Date.now();
  const arr = state.rate.get(key) || [];
  arr.push(now);
  state.rate.set(key, arr);
  const c = state.chain.get(project) || { depth: 0, last: 0 };
  c.depth += 1;
  c.last = now;
  state.chain.set(project, c);
}

/** Per-project loop guard. Returns false if the chain cap is hit. */
function chainOk(state: State, project: string, cfg: SpawnerConfig): boolean {
  const now = Date.now();
  const c = state.chain.get(project) || { depth: 0, last: 0 };
  if (now - c.last > cfg.idleResetSeconds * 1000) c.depth = 0;
  state.chain.set(project, c);
  return c.depth < cfg.maxHops;
}

function launchHeadless(
  cfg: SpawnerConfig,
  project: string,
  role: string,
  files: { mcp: string; settings: string },
  opts: {
    cwd: string;
    model?: string;
    permissionMode: string;
    resumeSessionId?: string;
  },
  onExit: (code: number | null, newSessionId: string | null) => void,
): void {
  const args = [
    ...cfg.command.slice(1),
    "--print",
    "--output-format",
    "json",
    "--mcp-config",
    files.mcp,
    "--settings",
    files.settings,
    "--strict-mcp-config",
    "--add-dir",
    opts.cwd,
    "--permission-mode",
    opts.permissionMode,
  ];
  if (opts.resumeSessionId) args.push("--resume", opts.resumeSessionId);
  if (opts.model) args.push("--model", opts.model);
  args.push("--disallowed-tools", ...cfg.denyTools); // variadic last; prompt via stdin

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BRIDGE_PROJECT: project,
    BRIDGE_ROLE: role,
    BRIDGE_HOP: "0",
  };
  delete env.BRIDGE_ADMIN; // a daemon started from an admin shell must not mint admin children
  const child = spawn(cfg.command[0], args, { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout!.on("data", (c) => (out += c));
  child.stdin!.write(cfg.prompt);
  child.stdin!.end();
  child.on("exit", (code) => {
    log(`session ${project}/${role} exited (code ${code ?? "?"})`);
    onExit(code, parseSessionId(out));
  });
  child.on("error", (err) => {
    log(`session ${project}/${role} failed to launch: ${err.message}`);
    onExit(1, null);
  });
}

/** session_id from headless `--output-format json` output (best effort). */
function parseSessionId(out: string): string | null {
  try {
    const v = JSON.parse(out);
    if (typeof v?.session_id === "string") return v.session_id;
  } catch {
    // fall through to regex for stream-json / noisy output
  }
  const m = out.match(/"session_id"\s*:\s*"([^"]+)"/);
  return m ? m[1] : null;
}

/** Is the registered tmux pane still alive? (auto driver's tmux gate) */
function paneAlive(cfg: SpawnerConfig, target: string): boolean {
  const r = spawnSync(
    cfg.tmuxCommand[0],
    [...cfg.tmuxCommand.slice(1), "display-message", "-pt", target, "ok"],
    { stdio: "ignore" },
  );
  return r.status === 0;
}

function nudgeTmux(
  cfg: SpawnerConfig,
  project: string,
  role: string,
  target: string,
): void {
  // Type the prompt as literal text first, then send Enter SEPARATELY a moment
  // later. Interactive TUIs (like Claude Code) drop a submit key that arrives in
  // the same burst as a long paste — the text lands in the box but isn't sent.
  const run = (extra: string[]) => {
    const c = spawn(
      cfg.tmuxCommand[0],
      [...cfg.tmuxCommand.slice(1), "send-keys", "-t", target, ...extra],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    c.on("error", (err) => log(`tmux send-keys to ${target} failed: ${err.message}`));
  };
  run(["-l", cfg.nudgePrompt]); // literal text (no key-name interpretation)
  setTimeout(() => run(["Enter"]), 700); // submit once the TUI has rendered it
}

type Wake =
  | { kind: "tmux"; target: string }
  | { kind: "resume"; sessionId: string; cwd: string }
  | { kind: "spawn"; cwd: string }
  | { kind: "defer"; reason: string } // leave cursor; recv hook delivers next turn
  | { kind: "skip"; reason: string }; // advance cursor

function pickWake(
  cfg: SpawnerConfig,
  project: string,
  role: string,
  resolved: { cwd?: string; tmuxTarget?: string },
): Wake {
  const rec = getSessionRecord(project, role);
  const cwd = resolved.cwd || rec?.cwd;

  if (cfg.driver === "tmux" || cfg.driver === "auto") {
    const target = resolved.tmuxTarget || getSessionPane(project, role);
    if (target) {
      // legacy "tmux" keeps its blind-nudge behavior; "auto" verifies first
      if (cfg.driver === "tmux" || paneAlive(cfg, target))
        return { kind: "tmux", target };
      forgetSessionPane(project, role); // dead pane: drop record field and legacy file
    }
    if (cfg.driver === "tmux")
      return {
        kind: "skip",
        reason: "no live tmux session registered (open it inside tmux, or set tmuxTarget)",
      };
  }

  if (cfg.driver === "resume" || cfg.driver === "auto") {
    if (rec?.sessionId && cwd) {
      const staleMs = cfg.staleSessionHours * 3_600_000;
      const fresh = !!rec.updatedAt && Date.now() - rec.updatedAt < staleMs;
      if (rec.live && fresh)
        return {
          kind: "defer",
          reason: "session is open interactively; its recv hook delivers on the next turn",
        };
      return { kind: "resume", sessionId: rec.sessionId, cwd };
    }
  }

  if (!cwd)
    return { kind: "skip", reason: `no cwd configured for '${project}/${role}'` };
  return { kind: "spawn", cwd };
}

function handle(
  state: State,
  cfg: SpawnerConfig,
  files: { mcp: string; settings: string },
  project: string,
  role: string,
): void {
  const key = `${project}/${role}`;
  const cursorName = spawnerCursorName(role);

  // single-flight for any headless launch (spawn or resume)
  if (cfg.driver !== "tmux" && state.active.has(key)) {
    state.pending.add(key);
    return;
  }

  const all = inboxMessages(project, role);
  const fresh = all.slice(getCursor(project, cursorName));
  if (fresh.length === 0) return;

  const resolved = resolveRole(cfg, project, role);
  if (!resolved.ok) {
    log(`skip ${key}: ${resolved.reason}`);
    setCursor(project, cursorName, all.length);
    return;
  }

  if (!chainOk(state, project, cfg)) {
    const c = state.chain.get(project)!;
    log(`loop guard: '${project}' chain depth ${c.depth} >= ${cfg.maxHops}, not waking ${role}`);
    setCursor(project, cursorName, all.length);
    return;
  }

  if (!rateOk(state, key, cfg)) {
    log(`rate limit: ${key} exceeded ${cfg.rateLimitPerMinute}/min, deferring`);
    return; // leave cursor; recv hook still delivers on the session's next turn
  }

  const wake = pickWake(cfg, project, role, resolved.role);

  if (wake.kind === "defer") {
    log(`defer ${key}: ${wake.reason}`);
    return; // leave cursor
  }
  if (wake.kind === "skip") {
    log(`skip ${key}: ${wake.reason}`);
    setCursor(project, cursorName, all.length);
    return;
  }

  if (wake.kind === "tmux") {
    const now = Date.now();
    const last = state.lastNudge.get(key) ?? 0;
    if (now - last < cfg.cooldownSeconds * 1000) return; // within cooldown; leave cursor
    setCursor(project, cursorName, all.length);
    state.lastNudge.set(key, now);
    recordWake(state, key, project);
    log(`nudge ${key} -> tmux ${wake.target} for ${fresh.length} msg(s)`);
    nudgeTmux(cfg, project, role, wake.target);
    return;
  }

  // headless: spawn or resume
  const prevCursor = getCursor(project, cursorName);
  setCursor(project, cursorName, all.length);
  state.active.add(key);
  recordWake(state, key, project);
  log(
    `${wake.kind} ${key} for ${fresh.length} msg(s)` +
      (wake.kind === "resume" ? ` (session ${wake.sessionId})` : "") +
      ` (chain ${state.chain.get(project)?.depth}/${cfg.maxHops})`,
  );
  launchHeadless(
    cfg,
    project,
    role,
    files,
    {
      cwd: wake.cwd,
      model: resolved.role.model,
      permissionMode: resolved.role.permissionMode,
      resumeSessionId: wake.kind === "resume" ? wake.sessionId : undefined,
    },
    (code, newSessionId) => {
      state.active.delete(key);
      state.pending.delete(key);
      if (wake.kind === "resume" && code !== 0 && !newSessionId) {
        // stale id (conversation file gone): drop it, rewind, retry -> spawn
        log(`resume failed for ${key}; clearing stored session id and retrying`);
        updateSessionRecord(project, role, { sessionId: null });
        setCursor(project, cursorName, prevCursor);
      } else if (newSessionId) {
        // headless resume returns a NEW session id every run — rotate it
        updateSessionRecord(project, role, {
          sessionId: newSessionId,
          cwd: wake.cwd,
          live: false,
        });
      }
      handle(state, loadConfig(), files, project, role);
    },
  );
}

function parseInboxPath(rel: string): { project: string; role: string } | null {
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return null;
  const file = parts[parts.length - 1];
  if (!file.endsWith(".inbox.jsonl")) return null;
  const project = parts[parts.length - 2];
  if (project.startsWith(".")) return null;
  const role = file.slice(0, -".inbox.jsonl".length);
  return { project, role };
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function rolesIn(root: string, project: string): string[] {
  try {
    return readdirSync(join(root, project))
      .filter((f) => f.endsWith(".inbox.jsonl"))
      .map((f) => f.slice(0, -".inbox.jsonl".length));
  } catch {
    return [];
  }
}

export function run(opts: { replay?: boolean } = {}): void {
  const cfg = loadConfig();
  const root = busRoot();
  if (!existsSync(root)) mkdirSync(root, { recursive: true });
  const files = ensureLaunchFiles();

  const state: State = {
    active: new Set(),
    pending: new Set(),
    rate: new Map(),
    chain: new Map(),
    lastNudge: new Map(),
  };

  // React to NEW messages only (unless replay).
  for (const projDir of safeReaddir(root)) {
    if (projDir.startsWith(".")) continue;
    for (const role of rolesIn(root, projDir)) {
      if (!opts.replay) {
        setCursor(projDir, spawnerCursorName(role), inboxMessages(projDir, role).length);
      }
    }
  }

  log(`driver=${cfg.driver} | watching ${root} (enabled=${cfg.enabled}, ` +
    `maxHops=${cfg.maxHops}, rate=${cfg.rateLimitPerMinute}/min, replay=${!!opts.replay})`);
  if (cfg.driver !== "tmux") log(`deny tools: ${cfg.denyTools.join(", ")}`);

  const debounce = new Map<string, NodeJS.Timeout>();
  watch(root, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const parsed = parseInboxPath(filename.toString());
    if (!parsed) return;
    const k = `${parsed.project}/${parsed.role}`;
    clearTimeout(debounce.get(k));
    debounce.set(
      k,
      setTimeout(() => {
        handle(state, loadConfig(), files, parsed.project, parsed.role); // reload config for live toggles
      }, 120),
    );
  });

  if (opts.replay) {
    for (const projDir of safeReaddir(root)) {
      if (projDir.startsWith(".")) continue;
      for (const role of rolesIn(root, projDir)) handle(state, cfg, files, projDir, role);
    }
  }
}
