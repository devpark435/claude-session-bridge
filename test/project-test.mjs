// .bridge.json discovery + loading: walk-up search, relative-cwd resolution.
import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findBridgeFile, loadBridgeFile } from "../dist/project.js";

const root = mkdtempSync(join(tmpdir(), "bridgefile-"));
const repo = join(root, "repo");
const deep = join(repo, "src", "sub");
mkdirSync(deep, { recursive: true });
writeFileSync(
  join(repo, ".bridge.json"),
  JSON.stringify({
    project: "shop",
    roles: {
      backend: { cwd: ".", model: "sonnet" },
      frontend: { cwd: "../shop-web" },
      qa: {},
    },
  }),
);

// walk-up finds it from a nested dir
assert.equal(findBridgeFile(deep), join(repo, ".bridge.json"));
// nothing above root -> null
assert.equal(findBridgeFile(root), null);

const bf = loadBridgeFile(deep);
assert.equal(bf.project, "shop");
assert.equal(bf.dir, repo);
assert.equal(bf.roles.backend.cwd, repo); // "." resolved to the file's dir
assert.equal(bf.roles.backend.model, "sonnet");
assert.equal(bf.roles.frontend.cwd, resolve(repo, "../shop-web"));
assert.equal(bf.roles.qa.cwd, repo); // omitted cwd defaults to the file's dir

// malformed file -> null (not a crash)
const bad = join(root, "bad");
mkdirSync(bad);
writeFileSync(join(bad, ".bridge.json"), "{nope");
assert.equal(loadBridgeFile(bad), null);
// missing project field -> null
const nop = join(root, "nop");
mkdirSync(nop);
writeFileSync(join(nop, ".bridge.json"), JSON.stringify({ roles: {} }));
assert.equal(loadBridgeFile(nop), null);

console.log("project-test: PASS");
