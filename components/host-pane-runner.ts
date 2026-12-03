/** Run the pane suite selected by Node through the host that supplies its test kit. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the host mounts and exercises the pane", (context) => {
  const plugin = fileURLToPath(new URL("../plugins/llm-fleet", import.meta.url));
  const folder = mkdtempSync(join(tmpdir(), "fleet-pane-suite-"));
  try {
    // The host accepts a plugin directory and runs every test in it. Give it
    // the installed plugin's complete tree with the one suite Node selected.
    const copy = join(folder, "llm-fleet");
    cpSync(plugin, copy, {
      recursive: true,
      filter: (path) => !/\.test\.tsx?$/.test(path) || basename(path) === "pane.test.ts",
    });
    const config = join(folder, "home");
    mkdirSync(config);
    const host = spawnSync(process.env.HOST_CLI || "claude", ["plugin", "test", copy], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: config },
      encoding: "utf8",
    });
    if (host.error) {
      // A machine with no host command cannot run this suite: it says so and
      // skips, as `make test-pane` reports itself unavailable without one.
      if ((host.error as NodeJS.ErrnoException).code === "ENOENT") {
        context.skip("no host command on this machine: name one with HOST_CLI");
        return;
      }
      throw host.error;
    }
    const output = host.stdout + host.stderr;
    assert.equal(host.status, 0, output);
    const count = output.match(/\bRan (\d+) tests? across 1 file\b/);
    assert.ok(count && Number(count[1]) > 0, "Host did not report a completed pane suite:\n" + output);
    context.diagnostic(count[1] + " native pane tests passed");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
