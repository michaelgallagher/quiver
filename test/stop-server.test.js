// Stopping the prototype server leaves nothing running (reliability-and-layout Phase 6).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const FIXTURE = path.join(__dirname, "fixtures", "stubborn-server");

test("stopping a server that ignores SIGTERM also stops what it started, and Quiver can exit", () => {
  // Run start/stop in its own Node process: if anything is left holding the
  // server's output pipe, that process never exits and the timeout fails it.
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "quiver-stop-")), "helper.pid");
  const script = `
    const { startServer, stopServer } = require(${JSON.stringify(path.join(__dirname, "..", "src", "crawler"))});
    (async () => {
      const { child } = await startServer(${JSON.stringify(FIXTURE)}, 4789);
      const helperPid = Number(require("fs").readFileSync(${JSON.stringify(pidFile)}, "utf-8"));
      await stopServer(child);
      // A killed process can take a moment to disappear.
      let helperAlive = true;
      for (let i = 0; i < 20 && helperAlive; i++) {
        try { process.kill(helperPid, 0); await new Promise((r) => setTimeout(r, 50)); } catch { helperAlive = false; }
      }
      console.log(JSON.stringify({ helperPid, helperAlive }));
    })();
  `;
  const res = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf-8",
    timeout: 20_000,
    env: { ...process.env, HELPER_PID_FILE: pidFile },
  });
  fs.rmSync(path.dirname(pidFile), { recursive: true, force: true });
  assert.notEqual(res.signal, "SIGTERM", `didn't exit within 20 s:\n${res.stdout}\n${res.stderr}`);
  const line = res.stdout.trim().split("\n").pop();
  const result = JSON.parse(line);
  assert.ok(result.helperPid, "the fixture reported its helper");
  assert.equal(result.helperAlive, false);
});
