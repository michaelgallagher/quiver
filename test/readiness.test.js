// Phase 5.1: wait for a ready signal and a still screen, not a fixed delay.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

// A fake xcrun on PATH. `simctl launch --console-pty` prints what FAKE_LAUNCH
// says, then stays running like the real console stream; `simctl io …
// screenshot <file>` writes frame N of FAKE_FRAMES (comma-separated),
// counting calls in a file, and repeats the last frame after that.
function withFakeXcrun(env, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-xcrun-"));
  fs.writeFileSync(path.join(dir, "xcrun"), `#!/bin/sh
if [ "$2" = "launch" ]; then
  case "$FAKE_LAUNCH" in
    ready) echo "starting"; echo "QUIVER_READY"; exec sleep 30 ;;
    silent) exec sleep 30 ;;
    fail) echo "launch failed: no such app" >&2; exit 4 ;;
  esac
fi
if [ "$2" = "io" ]; then
  n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$FAKE_COUNT"
  frame=$(echo "$FAKE_FRAMES" | cut -d, -f$n); [ -z "$frame" ] && frame=$(echo "$FAKE_FRAMES" | tr , '\\n' | tail -1)
  printf "%s" "$frame" > "$5"
fi
`, { mode: 0o755 });
  const saved = { ...process.env };
  Object.assign(process.env, env, { PATH: `${dir}:${process.env.PATH}`, FAKE_COUNT: path.join(dir, "count") });
  const done = () => { process.env = saved; fs.rmSync(dir, { recursive: true, force: true }); };
  return Promise.resolve().then(() => fn(dir)).finally(done);
}

const { launchWithConsole, screenshotWhenStill } = require("../src/swift-spike-runner");

test("launch: ready when the app prints QUIVER_READY", () =>
  withFakeXcrun({ FAKE_LAUNCH: "ready" }, async () => {
    const l = launchWithConsole("udid", "app", "profile");
    assert.equal(await l.waitForReady(5000), "ready");
    l.stop();
  }));

test("launch: timeout when it never does, exited when the launch fails", () =>
  withFakeXcrun({ FAKE_LAUNCH: "silent" }, async () => {
    const l = launchWithConsole("udid", "app", "profile");
    assert.equal(await l.waitForReady(300), "timeout");
    l.stop();
    process.env.FAKE_LAUNCH = "fail";
    const f = launchWithConsole("udid", "app", "profile");
    assert.equal(await f.waitForReady(5000), "exited");
    assert.match(f.output(), /no such app/);
  }));

test("screenshot: kept once two frames in a row match", () =>
  withFakeXcrun({ FAKE_FRAMES: "push-start,push-mid,settled,settled" }, async (dir) => {
    const dest = path.join(dir, "shot.png");
    const r = await screenshotWhenStill("udid", dest, { maxWaitMs: 5000 });
    assert.deepEqual(r, { ok: true, shots: 4 });
    assert.equal(fs.readFileSync(dest, "utf-8"), "settled");
    assert.equal(fs.readFileSync(process.env.FAKE_COUNT, "utf-8").trim(), "4");
    assert.ok(!fs.existsSync(`${dest}.still.png`), "temp file removed");
  }));

test("screenshot: maxWaitMs 0 takes exactly one", () =>
  withFakeXcrun({ FAKE_FRAMES: "a,b" }, async (dir) => {
    const dest = path.join(dir, "shot.png");
    assert.deepEqual(await screenshotWhenStill("udid", dest, { maxWaitMs: 0 }), { ok: true, shots: 1 });
    assert.equal(fs.readFileSync(dest, "utf-8"), "a");
  }));

test("screenshot: a screen that never settles keeps the latest frame at the time limit", () =>
  withFakeXcrun({ FAKE_FRAMES: "a,b,a,b,a,b,a,b,a,b,a,b,a,b,a,b,a,b,a,b" }, async (dir) => {
    const dest = path.join(dir, "shot.png");
    const t0 = Date.now();
    const r = await screenshotWhenStill("udid", dest, { maxWaitMs: 400 });
    assert.equal(r.ok, true);
    assert.ok(Date.now() - t0 < 3000);
    assert.match(fs.readFileSync(dest, "utf-8"), /^[ab]$/);
  }));

test("generated Swift prints the ready line after each kind of last step", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/swift-injector.js"), "utf-8");
  const m = { exports: {} };
  new Function("require", "module", "exports", "__filename", "__dirname",
    `${src}\nmodule.exports.g = { generateTaskCode, generateSubHostTaskCode, generateSheetTriggerTask, DEEP_FLOW_STACK_STRUCT };`,
  )(require("module").createRequire(path.join(__dirname, "../src/swift-injector.js")), m, m.exports);
  const g = m.exports.g;
  const host = g.generateTaskCode([{ routeKey: "profile", caseExpr: ".profile" }], new Set(["A"]), "Dest");
  const READY = /Task \{ @MainActor in .*animationKeys\(\).*print\("QUIVER_READY"\); fflush\(stdout\) \}/;
  assert.match(host, /guard let level1 else \{ Task \{ @MainActor in .*\}; return \}/);
  assert.match(host, /if pushed == segments\.count \{ Task \{ @MainActor in/);
  assert.match(host, READY);
  const sheet = g.generateSheetTriggerTask("P", [{ kind: "bool", stateVar: "show", routeSegment: "S", routeFull: "p/S" }]);
  assert.match(sheet, /show = true; if segments\.last == "S" \{ Task \{ @MainActor in/);
  assert.match(g.generateSubHostTaskCode("Sub", new Set(["X"]), "path"), /path\.append\(segment\)\n\s+\}\n\s+Task \{ @MainActor in/);
  assert.match(g.DEEP_FLOW_STACK_STRUCT, /quiverPath\.append\(segment\)\n\s+\}\n\s+Task \{ @MainActor in/);
});

test("generated Android test waits for a still frame, not a fixed sleep", () => {
  const { generateAndroidTest } = require("../src/android-test-generator");
  const kt = generateAndroidTest({ nodes: [{ id: "home", type: "screen", rawRoute: "home" }], edges: [] }, "com.example", "com.example.MainActivity");
  assert.ok(!kt.includes("Thread.sleep(500)"));
  assert.match(kt, /val bitmap = captureWhenStill\(\)/);
  assert.match(kt, /current\.sameAs\(previous\)/);
  assert.match(kt, /import android\.os\.SystemClock/);
});
