// install copies the runtime out of the package dir (npx-cache-safe) and
// uninstall reverses exactly what install added.
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, uninstall, doctor } from "../dist/install.js";
import { busRoot } from "../dist/bus.js";

const configDir = mkdtempSync(join(tmpdir(), "bridge-cfg-"));
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// default install: runtime copied under busRoot, settings point there
const r = install({ configDir });
assert.ok(r.runtimeDir, "install must report runtimeDir");
assert.ok(r.runtimeDir.startsWith(join(busRoot(), "runtime")), r.runtimeDir);
assert.ok(r.runtimeDir.includes(version), "runtime dir must be versioned");
assert.ok(existsSync(join(r.runtimeDir, "dist", "server.js")), "server.js copied");
assert.ok(existsSync(join(r.runtimeDir, "dist", "hooks", "recv.js")), "hooks copied");

const settings = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf8"));
assert.ok(
  settings.mcpServers["session-bridge"].args[0].startsWith(r.runtimeDir),
  "MCP server path must be the runtime copy",
);
const hookCmds = JSON.stringify(settings.hooks);
assert.ok(!hookCmds.includes("/dist/hooks/recv.js\"") || hookCmds.includes(r.runtimeDir),
  "hook paths must point at the runtime copy");

// idempotent re-run: nothing newly added
const r2 = install({ configDir });
assert.equal(r2.added.length, 0);

// --no-copy (dev): registers repo dist paths, no runtime requirement
const devDir = mkdtempSync(join(tmpdir(), "bridge-dev-"));
const rd = install({ configDir: devDir, noCopy: true });
assert.equal(rd.runtimeDir, undefined);

// uninstall: removes exactly our entries, leaves foreign config alone
const foreignDir = mkdtempSync(join(tmpdir(), "bridge-un-"));
const { writeFileSync } = await import("node:fs");
writeFileSync(
  join(foreignDir, "settings.json"),
  JSON.stringify({
    mcpServers: { other: { command: "x" } },
    hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "other-hook" }] }],
      // foreign hook whose filename merely CONTAINS "session.js" — must survive
      SessionStart: [
        { hooks: [{ type: "command", command: "node /home/user/.claude/hooks/auth-session.js" }] },
      ],
    },
    theme: "dark",
  }),
);
install({ configDir: foreignDir });
const u = uninstall({ configDir: foreignDir });
const after = JSON.parse(readFileSync(join(foreignDir, "settings.json"), "utf8"));
assert.ok(u.removed.length >= 4, `expected >=4 removals, got ${u.removed.length}`);
assert.ok(after.mcpServers.other, "foreign MCP server must survive");
assert.equal(after.mcpServers["session-bridge"], undefined);
assert.ok(JSON.stringify(after.hooks).includes("other-hook"), "foreign hook must survive");
assert.ok(!JSON.stringify(after.hooks).includes("hooks/recv.js"), "our recv hook removed");
assert.ok(!JSON.stringify(after.hooks).includes("hooks/session.js"), "our session hooks removed");
assert.ok(
  JSON.stringify(after.hooks).includes("auth-session.js"),
  "foreign hook with a session.js-containing name must survive",
);
assert.equal(after.theme, "dark", "unrelated settings untouched");

console.log("install-test: PASS");
