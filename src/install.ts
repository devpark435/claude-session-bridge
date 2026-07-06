/**
 * Auto-install / health-check the bridge into the ACTIVE Claude config dir.
 *
 * Claude Code reads settings from `$CLAUDE_CONFIG_DIR/settings.json` when that
 * env var is set (e.g. a separate work account), otherwise `~/.claude`. Editing
 * the wrong one is a common footgun — so `install` and `doctor` always target
 * the config dir the CURRENT session is actually using.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { busRoot } from "./bus.js";

const distDir = dirname(fileURLToPath(import.meta.url)); // this file lives in dist/
const serverPath = join(distDir, "server.js");
const recvHookPath = join(distDir, "hooks", "recv.js");
const blockGitPath = join(distDir, "hooks", "block-git.js");
const sessionHookPath = join(distDir, "hooks", "session.js");

/** Package root (package.json lives next to dist/). */
const pkgRoot = join(distDir, "..");

function pkgVersion(): string {
  try {
    return JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Copy the runtime (dist/) to <busRoot>/runtime/<version>/ so registered
 * paths survive npx cache pruning and package updates. Returns the dir.
 */
function ensureRuntime(): string {
  const base = join(busRoot(), "runtime");
  const dir = join(base, pkgVersion());
  cpSync(distDir, join(dir, "dist"), { recursive: true });
  // retire other versions (best effort)
  try {
    for (const d of readdirSync(base)) {
      if (d !== pkgVersion()) rmSync(join(base, d), { recursive: true, force: true });
    }
  } catch {
    // base may not be listable; not fatal
  }
  return dir;
}

export function activeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

function settingsFile(dir: string): string {
  return join(dir, "settings.json");
}

function readSettings(p: string): any {
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Does a hook command reference one of OUR scripts? Needles are anchored on
 * the `hooks/<file>.js` path segment so foreign scripts whose names merely
 * contain e.g. "session.js" (like `auth-session.js`) never match. Separators
 * are normalized so Windows-style registered paths still match. Path-anchored
 * matching is best-effort: a foreign hook literally at some ".../hooks/session.js"
 * would still match — accepted residual risk.
 */
function commandMatches(cmd: string, needle: string): boolean {
  return String(cmd || "").replace(/\\/g, "/").includes(needle);
}

function hasHookCommand(groups: any[] | undefined, needle: string): boolean {
  return (groups || []).some((g) =>
    (g?.hooks || []).some((h: any) => commandMatches(h?.command, needle)),
  );
}

export interface InstallResult {
  configDir: string;
  settings: string;
  added: string[];
  alreadyPresent: string[];
  runtimeDir?: string;
}

/** Find the hook entry (if any) whose command matches `needle`, for in-place path updates. */
function findHookEntry(groups: any[] | undefined, needle: string): any | undefined {
  for (const g of groups || []) {
    for (const h of g?.hooks || []) {
      if (commandMatches(h?.command, needle)) return h;
    }
  }
  return undefined;
}

export function install(
  opts: { configDir?: string; noBlockGit?: boolean; noCopy?: boolean } = {},
): InstallResult {
  const dir = opts.configDir || activeConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const p = settingsFile(dir);
  const s = readSettings(p);
  const added: string[] = [];
  const already: string[] = [];

  let serverJs = serverPath;
  let recvJs = recvHookPath;
  let blockGitJs = blockGitPath;
  let sessionJs = sessionHookPath;
  let runtimeDir: string | undefined;
  if (!opts.noCopy) {
    runtimeDir = ensureRuntime();
    const rd = join(runtimeDir, "dist");
    serverJs = join(rd, "server.js");
    recvJs = join(rd, "hooks", "recv.js");
    blockGitJs = join(rd, "hooks", "block-git.js");
    sessionJs = join(rd, "hooks", "session.js");
  }

  s.mcpServers ??= {};
  if (!s.mcpServers["session-bridge"]) {
    s.mcpServers["session-bridge"] = { command: "node", args: [serverJs] };
    added.push("mcpServers.session-bridge");
  } else if (s.mcpServers["session-bridge"].args?.[0] !== serverJs) {
    s.mcpServers["session-bridge"].args = [serverJs];
    added.push("mcpServers.session-bridge (updated path)");
  } else already.push("mcpServers.session-bridge");

  s.hooks ??= {};
  s.hooks.UserPromptSubmit ??= [];
  {
    const entry = findHookEntry(s.hooks.UserPromptSubmit, "hooks/recv.js");
    if (!entry) {
      s.hooks.UserPromptSubmit.push({ hooks: [{ type: "command", command: `node ${recvJs}` }] });
      added.push("hooks.UserPromptSubmit (recv)");
    } else if (entry.command !== `node ${recvJs}`) {
      entry.command = `node ${recvJs}`;
      added.push("hooks.UserPromptSubmit (recv) (updated path)");
    } else already.push("hooks.UserPromptSubmit (recv)");
  }

  if (!opts.noBlockGit) {
    s.hooks.PreToolUse ??= [];
    const entry = findHookEntry(s.hooks.PreToolUse, "hooks/block-git.js");
    if (!entry) {
      s.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: `node ${blockGitJs}` }] });
      added.push("hooks.PreToolUse (block-git)");
    } else if (entry.command !== `node ${blockGitJs}`) {
      entry.command = `node ${blockGitJs}`;
      added.push("hooks.PreToolUse (block-git) (updated path)");
    } else already.push("hooks.PreToolUse (block-git)");
  }

  s.hooks.SessionStart ??= [];
  {
    const entry = findHookEntry(s.hooks.SessionStart, "hooks/session.js");
    if (!entry) {
      s.hooks.SessionStart.push({
        hooks: [{ type: "command", command: `node ${sessionJs} start` }],
      });
      added.push("hooks.SessionStart (registry)");
    } else if (entry.command !== `node ${sessionJs} start`) {
      entry.command = `node ${sessionJs} start`;
      added.push("hooks.SessionStart (registry) (updated path)");
    } else already.push("hooks.SessionStart (registry)");
  }

  s.hooks.SessionEnd ??= [];
  {
    const entry = findHookEntry(s.hooks.SessionEnd, "hooks/session.js");
    if (!entry) {
      s.hooks.SessionEnd.push({
        hooks: [{ type: "command", command: `node ${sessionJs} end` }],
      });
      added.push("hooks.SessionEnd (registry)");
    } else if (entry.command !== `node ${sessionJs} end`) {
      entry.command = `node ${sessionJs} end`;
      added.push("hooks.SessionEnd (registry) (updated path)");
    } else already.push("hooks.SessionEnd (registry)");
  }

  writeFileSync(p, JSON.stringify(s, null, 2) + "\n");
  return { configDir: dir, settings: p, added, alreadyPresent: already, runtimeDir };
}

export interface UninstallResult {
  configDir: string;
  settings: string;
  removed: string[];
}

// Path-anchored (see commandMatches) so foreign hooks like auth-session.js survive.
const HOOK_NEEDLES = ["hooks/recv.js", "hooks/block-git.js", "hooks/session.js"] as const;

/** Reverse of install(): remove our MCP server + hook entries, nothing else. */
export function uninstall(opts: { configDir?: string; purge?: boolean } = {}): UninstallResult {
  const dir = opts.configDir || activeConfigDir();
  const p = settingsFile(dir);
  const s = readSettings(p);
  const removed: string[] = [];

  if (s.mcpServers?.["session-bridge"]) {
    delete s.mcpServers["session-bridge"];
    removed.push("mcpServers.session-bridge");
  }
  for (const event of ["UserPromptSubmit", "PreToolUse", "SessionStart", "SessionEnd"]) {
    const groups = s.hooks?.[event];
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter(
      (g: any) =>
        !(g?.hooks || []).some((h: any) =>
          HOOK_NEEDLES.some((n) => commandMatches(h?.command, n)),
        ),
    );
    if (kept.length !== groups.length) {
      s.hooks[event] = kept;
      removed.push(`hooks.${event}`);
    }
  }
  writeFileSync(p, JSON.stringify(s, null, 2) + "\n");

  if (opts.purge) {
    rmSync(busRoot(), { recursive: true, force: true });
    removed.push(`purged ${busRoot()}`);
  }
  return { configDir: dir, settings: p, removed };
}

export interface Health {
  configDirSource: string;
  configDir: string;
  settings: string;
  distBuilt: boolean;
  mcpRegistered: boolean;
  recvHook: boolean;
  blockGitHook: boolean;
  sessionHooks: boolean;
  runtimeDir: string | null;
  runtimeVersion: string | null;
}

export function doctor(): Health {
  const dir = activeConfigDir();
  const p = settingsFile(dir);
  const s = readSettings(p);
  const registeredServerPath: string | undefined = s?.mcpServers?.["session-bridge"]?.args?.[0];

  const runtimeBase = join(busRoot(), "runtime");
  let runtimeDir: string | null = null;
  let runtimeVersion: string | null = null;
  if (registeredServerPath) {
    const rel = relative(runtimeBase, registeredServerPath);
    if (rel && !rel.startsWith("..") && rel !== registeredServerPath) {
      const version = rel.split(sep)[0];
      if (version) {
        runtimeVersion = version;
        runtimeDir = join(runtimeBase, version);
      }
    }
  }

  return {
    configDirSource: process.env.CLAUDE_CONFIG_DIR
      ? "CLAUDE_CONFIG_DIR"
      : "default (~/.claude)",
    configDir: dir,
    settings: p,
    distBuilt: existsSync(registeredServerPath || serverPath),
    mcpRegistered: !!s?.mcpServers?.["session-bridge"],
    recvHook: hasHookCommand(s?.hooks?.UserPromptSubmit, "hooks/recv.js"),
    blockGitHook: hasHookCommand(s?.hooks?.PreToolUse, "hooks/block-git.js"),
    sessionHooks:
      hasHookCommand(s?.hooks?.SessionStart, "hooks/session.js") &&
      hasHookCommand(s?.hooks?.SessionEnd, "hooks/session.js"),
    runtimeDir,
    runtimeVersion,
  };
}
