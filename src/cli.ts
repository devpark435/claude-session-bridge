#!/usr/bin/env node
/**
 * Session Bridge CLI — manual inspection and control of the bus.
 *
 * Identity comes from BRIDGE_PROJECT / BRIDGE_ROLE in the environment, e.g.
 *   BRIDGE_PROJECT=myapp BRIDGE_ROLE=cli session-bridge recv
 */
import { spawn, spawnSync } from "node:child_process";
import { busRoot, identity, listRoles, recv, register, send, tail } from "./bus.js";
import {
  configPath,
  loadConfig,
  saveConfig,
  setEnabled,
  setRoleField,
  type RoleConfig,
} from "./config.js";
import { run as runSpawner } from "./spawner.js";
import { activeConfigDir, doctor, install, uninstall } from "./install.js";
import { loadBridgeFile } from "./project.js";

function usage(): never {
  process.stderr.write(
    `session-bridge — Claude Code session message bus

Usage (set BRIDGE_PROJECT and BRIDGE_ROLE first):
  session-bridge whoami                 Show identity + roles in project
  session-bridge roles                  List roles registered in the project
  session-bridge send <to> <body...>    Send a message ("*" = broadcast)
  session-bridge recv                   Read + consume unread messages
  session-bridge peek                   Read unread messages without consuming
  session-bridge tail [limit]           Show recent inbox messages (default 50)
  session-bridge root                   Print the bus root directory

Start sessions (reads .bridge.json in this repo — see README):
  session-bridge up <role> [--admin]    Launch claude as <role> (env injected)
  session-bridge up                     In tmux: one pane per role. Else: list commands

Setup (targets the ACTIVE config dir — $CLAUDE_CONFIG_DIR or ~/.claude):
  session-bridge install [--no-block-git] [--no-copy] [--config-dir <dir>]
                                        Register MCP server + hooks (idempotent).
                                        Copies the runtime to <bus root>/runtime/<version>
                                        so registered paths survive npx cache pruning
                                        (--no-copy registers the repo's dist/ instead, for dev).
  session-bridge uninstall [--purge --yes] [--config-dir <dir>]
                                        Remove our MCP server + hook entries (leaves
                                        everything else untouched). --purge --yes also
                                        wipes the entire bus (messages, registry, runtime).
  session-bridge doctor                 Show which config dir is active + what's set up

Event spawner (auto-wake sessions on new messages):
  session-bridge spawner run [--replay]        Run the daemon (foreground)
  session-bridge spawner status                Show config + spawnable roles
  session-bridge spawner on  [project] [role]  Enable (global/project/role)
  session-bridge spawner off [project] [role]  Disable (global/project/role)
  session-bridge spawner set <project> <role> <key=value>...
                                               e.g. cwd=/path model=sonnet

Env:
  BRIDGE_PROJECT   project namespace (required)
  BRIDGE_ROLE      this client's role (required)
  BRIDGE_ROOT      bus root dir (default ~/.claude/bridge)
`,
  );
  process.exit(1);
}

function out(value: unknown): void {
  process.stdout.write(
    (typeof value === "string" ? value : JSON.stringify(value, null, 2)) + "\n",
  );
}

const [cmd, ...rest] = process.argv.slice(2);

switch (cmd) {
  case "root": {
    out(busRoot());
    break;
  }
  case "whoami": {
    const me = identity();
    out({ ...me, roles: listRoles(me.project) });
    break;
  }
  case "roles": {
    const me = identity();
    out({ project: me.project, roles: listRoles(me.project) });
    break;
  }
  case "send": {
    const me = identity();
    register(me);
    const to = rest[0];
    const body = rest.slice(1).join(" ");
    if (!to || !body) usage();
    const { envelope, delivered } = send(me, to, body);
    out({ ok: true, id: envelope.id, to, delivered });
    break;
  }
  case "recv": {
    const me = identity();
    register(me);
    out({ messages: recv(me) });
    break;
  }
  case "peek": {
    const me = identity();
    register(me);
    out({ messages: recv(me, { peek: true }) });
    break;
  }
  case "tail": {
    const me = identity();
    register(me);
    const limit = rest[0] ? parseInt(rest[0], 10) : 50;
    out({ messages: tail(me.project, me.role, limit) });
    break;
  }
  case "up": {
    const admin = rest.includes("--admin");
    const role = rest.find((a) => !a.startsWith("--"));
    const bf = loadBridgeFile();
    if (!bf) {
      process.stderr.write(
        `No .bridge.json found (searched from ${process.cwd()} upward).\n` +
          `Create one in your repo root, e.g.:\n` +
          `  { "project": "shop", "roles": { "backend": { "cwd": "." }, "web": { "cwd": "../shop-web" } } }\n`,
      );
      process.exit(1);
    }

    // Role names reach a tmux shell command line below — reject anything from
    // the repo-committed .bridge.json that could smuggle in shell syntax.
    const SAFE_ROLE = /^[A-Za-z0-9._-]+$/;
    const badRoles = Object.keys(bf.roles).filter((n) => !SAFE_ROLE.test(n));
    if (badRoles.length > 0) {
      process.stderr.write(
        `unsafe role name(s) in .bridge.json: ${badRoles.join(", ")} — use only letters, digits, ., _, -\n`,
      );
      process.exit(1);
    }

    if (!role) {
      const names = Object.keys(bf.roles);
      if (names.length === 0) {
        process.stderr.write(`.bridge.json has no roles.\n`);
        process.exit(1);
      }
      if (process.env.TMUX) {
        // one new pane per role; the user's current pane is left alone
        const self = process.argv[1]; // dist/cli.js
        for (const name of names) {
          spawnSync(
            "tmux",
            ["split-window", "-c", bf.roles[name].cwd!, `node "${self}" up ${name}`],
            { stdio: "inherit" },
          );
        }
        spawnSync("tmux", ["select-layout", "tiled"], { stdio: "ignore" });
        out({ ok: true, project: bf.project, panes: names });
      } else {
        out(
          `Project '${bf.project}' — run each role in its own terminal:\n` +
            names.map((n) => `  session-bridge up ${n}`).join("\n"),
        );
      }
      break;
    }

    const rc = bf.roles[role];
    if (!rc) {
      process.stderr.write(
        `role '${role}' is not in .bridge.json (roles: ${Object.keys(bf.roles).join(", ")}).\n`,
      );
      process.exit(1);
    }

    // Reflect the declaration into the spawner config, but never overwrite
    // explicit global settings (existing values win).
    let cfg = loadConfig();
    const existing = cfg.projects[bf.project]?.roles?.[role] ?? {};
    if (!existing.cwd && rc.cwd) cfg = setRoleField(cfg, bf.project, role, "cwd", rc.cwd);
    if (!existing.model && rc.model) cfg = setRoleField(cfg, bf.project, role, "model", rc.model);
    if (!existing.permissionMode && rc.permissionMode)
      cfg = setRoleField(cfg, bf.project, role, "permissionMode", rc.permissionMode);
    saveConfig(cfg);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      BRIDGE_PROJECT: bf.project,
      BRIDGE_ROLE: role,
    };
    if (admin) env.BRIDGE_ADMIN = "1";

    // BRIDGE_CLAUDE_CMD: test hook / custom launcher ("node /stub.mjs" ok)
    const [cmd0, ...cmdArgs] = (process.env.BRIDGE_CLAUDE_CMD || "claude").split(" ");
    const child = spawn(cmd0, cmdArgs, {
      cwd: rc.cwd,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.on("exit", (code) => process.exit(code ?? 0));
    child.on("error", (err) => {
      process.stderr.write(`failed to launch '${cmd0}': ${err.message}\n`);
      process.exit(1);
    });
    break;
  }
  case "install": {
    const configDir = rest.includes("--config-dir")
      ? rest[rest.indexOf("--config-dir") + 1]
      : undefined;
    const r = install({
      configDir,
      noBlockGit: rest.includes("--no-block-git"),
      noCopy: rest.includes("--no-copy"),
    });
    out({
      ok: true,
      ...r,
      note:
        r.added.length > 0
          ? "Restart your Claude session for the changes to take effect."
          : "Already installed — nothing to do.",
    });
    break;
  }
  case "uninstall": {
    const configDir = rest.includes("--config-dir")
      ? rest[rest.indexOf("--config-dir") + 1]
      : undefined;
    const purge = rest.includes("--purge");
    if (purge && !rest.includes("--yes")) {
      process.stderr.write(
        `--purge deletes the entire bus (messages, session registry, runtime) at ${busRoot()}.\n` +
          `Re-run with --yes to confirm: session-bridge uninstall --purge --yes\n`,
      );
      process.exit(1);
    }
    const r = uninstall({ configDir, purge });
    out({ ok: true, ...r, note: "Restart Claude sessions to release the old server process." });
    break;
  }
  case "doctor": {
    const h = doctor();
    const mark = (b: boolean) => (b ? "✓" : "✗");
    out(
      `Session Bridge — health check\n` +
        `  config dir : ${h.configDir}  (${h.configDirSource})\n` +
        `  settings   : ${h.settings}\n` +
        `  ${mark(h.distBuilt)} dist built (run \`npm run build\` if ✗)\n` +
        `  ${mark(h.mcpRegistered)} MCP server registered\n` +
        `  ${mark(h.recvHook)} receive hook (UserPromptSubmit)\n` +
        `  ${mark(h.blockGitHook)} block-git hook (PreToolUse)\n` +
        `  ${mark(h.sessionHooks)} session registry hooks (SessionStart/SessionEnd)\n` +
        `  runtime    : ${h.runtimeDir ? `${h.runtimeDir} (v${h.runtimeVersion})` : "not copied (--no-copy dev install, or not yet installed)"}\n` +
        (h.mcpRegistered && h.recvHook && h.sessionHooks
          ? "  → ready."
          : `  → run \`session-bridge install\` (in THIS session, so it targets ${activeConfigDir()}).`),
    );
    break;
  }
  case "spawner": {
    const [sub, ...sargs] = rest;
    switch (sub) {
      case "run": {
        runSpawner({ replay: sargs.includes("--replay") });
        break; // run() installs a watcher and keeps the process alive
      }
      case "status": {
        const cfg = loadConfig();
        out({ configPath: configPath(), ...cfg });
        break;
      }
      case "on":
      case "off": {
        const cfg = loadConfig();
        const [project, role] = sargs;
        saveConfig(setEnabled(cfg, sub === "on", project, role));
        out({
          ok: true,
          scope: role
            ? `${project}/${role}`
            : project
              ? project
              : "global",
          enabled: sub === "on",
        });
        break;
      }
      case "set": {
        const [project, role, ...pairs] = sargs;
        if (!project || !role || pairs.length === 0) usage();
        let cfg = loadConfig();
        for (const pair of pairs) {
          const idx = pair.indexOf("=");
          if (idx === -1) usage();
          const key = pair.slice(0, idx) as keyof RoleConfig;
          const value = pair.slice(idx + 1);
          cfg = setRoleField(cfg, project, role, key, value);
        }
        saveConfig(cfg);
        out({ ok: true, project, role, set: pairs });
        break;
      }
      default:
        usage();
    }
    break;
  }
  default:
    usage();
}
