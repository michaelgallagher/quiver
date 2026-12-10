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
if [ "$2" = "get_app_container" ]; then echo "$FAKE_DATA"; exit 0; fi
if [ "$2" = "terminate" ]; then exit 0; fi
if [ "$2" = "launch" ] && [ "$6" = "-quiverBatch" ]; then
  [ -n "$FAKE_NO_BATCH" ] && exec sleep 30
  echo "-quiverStart $8" >> "$FAKE_DATA/launches"
  n=0
  while IFS= read -r route || [ -n "$route" ]; do
    if [ $n -ge $8 ]; then
      printf "QUIVER_START|%s\r\n" $n
      [ "$n" = "$FAKE_CRASH_AT" ] && [ ! -f "$FAKE_DATA/crashed" ] && { touch "$FAKE_DATA/crashed"; exit 1; }
      printf "QUIVER_READY|%s\r\n" $n
      while [ ! -f "$FAKE_DATA/tmp/quiver-ack-$n" ]; do sleep 0.02; done
    fi
    n=$((n+1))
  done < "$FAKE_DATA/tmp/quiver-routes.txt"
  echo "QUIVER_DONE"; exec sleep 30
fi
if [ "$2" = "launch" ]; then
  case "$FAKE_LAUNCH" in
    ready) echo "starting"; echo "QUIVER_READY"; exec sleep 30 ;;
    silent) exec sleep 30 ;;
    fail) echo "launch failed: no such app" >&2; exit 4 ;;
    late-fail) (sleep 0.2; echo "launch failed: no such app" >&2) & exit 4 ;;
    held-open) (exec sleep 5) & exit 4 ;;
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

const { launchWithConsole, screenshotWhenStill, captureBatch } = require("../src/ios-capture");

// Jobs as the runner makes them, and a record/shoot pair that notes what
// happened instead of touching the simulator.
function batchJobs(n) {
  return Array.from({ length: n }, (_, i) => ({ node: { id: `S${i}` }, nodeId: `S${i}`, route: `r${i}/S${i}`, deep: false }));
}
function batchSpies() {
  const shots = [];
  return {
    shots,
    shoot: async (job, ready) => ({ ok: true, shots: 1, ready }),
    record: (job, shot, ready) => shots.push(`${job.nodeId}:${ready}`),
  };
}

test("launch: ready when the app prints QUIVER_READY", () =>
  withFakeXcrun({ FAKE_LAUNCH: "ready" }, async () => {
    const l = launchWithConsole("udid", "app", ["-quiverRoute", "profile"]);
    assert.equal(await l.waitForReady(5000), "ready");
    l.stop();
  }));

test("launch: timeout when it never does, exited when the launch fails", () =>
  withFakeXcrun({ FAKE_LAUNCH: "silent" }, async () => {
    const l = launchWithConsole("udid", "app", ["-quiverRoute", "profile"]);
    assert.equal(await l.waitForReady(300), "timeout");
    l.stop();
    process.env.FAKE_LAUNCH = "fail";
    const f = launchWithConsole("udid", "app", ["-quiverRoute", "profile"]);
    assert.equal(await f.waitForReady(5000), "exited");
    assert.match(f.output(), /no such app/);
  }));

test("launch: the error message is kept when it arrives after the launch exits", () =>
  // What CI hit: the process can exit before its last output is read.
  withFakeXcrun({ FAKE_LAUNCH: "late-fail" }, async () => {
    const f = launchWithConsole("udid", "app", ["-quiverRoute", "profile"]);
    assert.equal(await f.waitForReady(5000), "exited");
    assert.match(f.output(), /no such app/);
  }));

test("launch: still reported as exited when something it started keeps the output open", () =>
  withFakeXcrun({ FAKE_LAUNCH: "held-open" }, async () => {
    const started = Date.now();
    const f = launchWithConsole("udid", "app", ["-quiverRoute", "profile"]);
    assert.equal(await f.waitForReady(4000), "exited");
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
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
  assert.match(host, /guard let level1 else \{ QuiverRoute\.signalReady\(\); return \}/);
  assert.match(host, /if pushed == segments\.count \{ QuiverRoute\.signalReady\(\) \}/);
  const sheet = g.generateSheetTriggerTask("P", [{ kind: "bool", stateVar: "show", routeSegment: "S", routeFull: "p/S" }]);
  assert.match(sheet, /show = true; if segments\.last == "S" \{ QuiverRoute\.signalReady\(\) \}/);
  assert.match(g.generateSubHostTaskCode("Sub", new Set(["X"]), "path"), /path\.append\(segment\)\n\s+\}\n\s+QuiverRoute\.signalReady\(\)/);
  assert.match(g.DEEP_FLOW_STACK_STRUCT, /quiverPath\.append\(segment\)\n\s+\}\n\s+QuiverRoute\.signalReady\(\)/);
  for (const code of [sheet, g.generateSubHostTaskCode("Sub", new Set(["X"]), "path"), g.DEEP_FLOW_STACK_STRUCT]) {
    assert.match(code, /guard let route = QuiverRoute\.current else \{ return \}/);
  }
});

test("generated Android test waits for a still frame, not a fixed sleep", () => {
  const { generateAndroidTest } = require("../src/android-test-generator");
  const kt = generateAndroidTest({ nodes: [{ id: "home", type: "screen", rawRoute: "home" }], edges: [] }, "com.example", "com.example.MainActivity");
  assert.ok(!kt.includes("Thread.sleep(500)"));
  assert.match(kt, /val bitmap = captureWhenStill\(\)/);
  assert.match(kt, /current\.sameAs\(previous\)/);
  assert.match(kt, /import android\.os\.SystemClock/);
});

test("batch: one launch captures every route in order, acknowledging each", () =>
  withFakeXcrun({}, async (dir) => {
    process.env.FAKE_DATA = dir;
    const jobs = batchJobs(4);
    const spy = batchSpies();
    const left = await captureBatch({ udid: "u", bundleId: "b", jobs, readyTimeoutMs: 3000, ...spy });
    assert.deepEqual(left, []);
    assert.deepEqual(spy.shots, ["S0:ready", "S1:ready", "S2:ready", "S3:ready"]);
    assert.equal(fs.readFileSync(path.join(dir, "tmp/quiver-routes.txt"), "utf-8"), "r0/S0\nr1/S1\nr2/S2\nr3/S3");
    assert.equal(fs.readFileSync(path.join(dir, "launches"), "utf-8"), "-quiverStart 0\n");
  }));

test("batch: a crash marks that route failed and relaunches from the next", () =>
  withFakeXcrun({ FAKE_CRASH_AT: "1" }, async (dir) => {
    process.env.FAKE_DATA = dir;
    const jobs = batchJobs(3);
    const spy = batchSpies();
    const warn = console.warn; console.warn = () => {};
    try {
      assert.deepEqual(await captureBatch({ udid: "u", bundleId: "b", jobs, readyTimeoutMs: 3000, ...spy }), []);
    } finally { console.warn = warn; }
    assert.deepEqual(spy.shots, ["S0:ready", "S2:ready"]);
    assert.equal(jobs[1].node.captureStatus, "failed");
    assert.equal(jobs[1].node.captureReason, "launch-failed");
    assert.equal(fs.readFileSync(path.join(dir, "launches"), "utf-8"), "-quiverStart 0\n-quiverStart 2\n");
  }));

test("batch: if batch mode never starts, every route is handed back", () =>
  withFakeXcrun({ FAKE_NO_BATCH: "1" }, async (dir) => {
    process.env.FAKE_DATA = dir;
    const jobs = batchJobs(2);
    const spy = batchSpies();
    const left = await captureBatch({ udid: "u", bundleId: "b", jobs, readyTimeoutMs: 1000, startTimeoutMs: 300, ...spy });
    assert.equal(left.length, 2);
    assert.deepEqual(spy.shots, []);
  }));

test("generated Swift: QuiverRoute holds the route and runs the batch", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/swift-injector.js"), "utf-8");
  const m = { exports: {} };
  new Function("require", "module", "exports", "__filename", "__dirname",
    `${src}\nmodule.exports.g = { generateTaskCode, QUIVER_ROUTE_STATE };`,
  )(require("module").createRequire(path.join(__dirname, "../src/swift-injector.js")), m, m.exports);
  const { generateTaskCode, QUIVER_ROUTE_STATE } = m.exports.g;
  const host = generateTaskCode([{ routeKey: "profile", caseExpr: ".profile" }], new Set(["A"]), "Dest");
  assert.match(host, /if QuiverRoute\.isBatch \{\n\s+await QuiverRoute\.runBatch\(navigate: quiverNavigate\)/);
  assert.ok(!host.includes("ProcessInfo"), "the route comes from QuiverRoute");
  assert.match(QUIVER_ROUTE_STATE, /print\("QUIVER_READY\|\\\(i\)"\)/);
  assert.match(QUIVER_ROUTE_STATE, /print\("QUIVER_START\|\\\(n\)"\)/);
  assert.match(QUIVER_ROUTE_STATE, /appendingPathComponent\("quiver-ack-\\\(n\)"\)/);
  assert.ok(!QUIVER_ROUTE_STATE.includes("setAnimationsEnabled"), "animations stay on");
  assert.ok(!QUIVER_ROUTE_STATE.includes("dismiss("), "no UIKit dismiss");
});

test("generated Swift: sheets close before each batched route and open again once settled", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/swift-injector.js"), "utf-8");
  const m = { exports: {} };
  new Function("require", "module", "exports", "__filename", "__dirname",
    `${src}\nmodule.exports.g = { generateSheetTriggerTask, QUIVER_ROUTE_STATE };`,
  )(require("module").createRequire(path.join(__dirname, "../src/swift-injector.js")), m, m.exports);
  const { generateSheetTriggerTask, QUIVER_ROUTE_STATE } = m.exports.g;
  const sheet = generateSheetTriggerTask("P", [
    { kind: "bool", stateVar: "show", routeSegment: "S", routeFull: "p/S" },
    { kind: "item", stateVar: "picked", routeSegment: "T", routeFull: "p/T", synthesizedValue: ".sample" },
  ]);
  // On appear, after the batch has finished closing the last route's sheets.
  assert.match(sheet, /\.task \{[^}]*await QuiverRoute\.untilSettled\(\)\n\s+guard let route = QuiverRoute\.current/);
  // Closed (false or nil) before the next route...
  assert.match(sheet, /QuiverRouteWillChange"\)\)\) \{ _ in\n\s+show = false; picked = nil\n/);
  // ...and opened again for it.
  assert.match(sheet, /QuiverRouteDidChange"\)\)\) \{ _ in\n\s+guard let route = QuiverRoute\.current[\s\S]*picked = \.sample/);
  // The batch posts both, and waits for nothing to be presented in between.
  const will = QUIVER_ROUTE_STATE.indexOf('Notification.Name("QuiverRouteWillChange")');
  const nav = QUIVER_ROUTE_STATE.indexOf("navigate(routes[n])");
  const wait = QUIVER_ROUTE_STATE.indexOf("presentedViewController != nil");
  const did = QUIVER_ROUTE_STATE.indexOf('Notification.Name("QuiverRouteDidChange")');
  assert.ok(will > 0 && will < nav && nav < wait && wait < did, "will change, navigate, wait, did change");
});

test("generated Swift: pushes inside a sheet run again when the batch moves on, once per route", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/swift-injector.js"), "utf-8");
  const m = { exports: {} };
  new Function("require", "module", "exports", "__filename", "__dirname",
    `${src}\nmodule.exports.g = { generateSubHostTaskCode, DEEP_FLOW_STACK_STRUCT, QUIVER_ROUTE_STATE };`,
  )(require("module").createRequire(path.join(__dirname, "../src/swift-injector.js")), m, m.exports);
  const { generateSubHostTaskCode, DEEP_FLOW_STACK_STRUCT, QUIVER_ROUTE_STATE } = m.exports.g;
  const sub = generateSubHostTaskCode("Sub", new Set(["X"]), "path");
  for (const code of [sub, DEEP_FLOW_STACK_STRUCT]) {
    // On appear and on each route change while the sheet stays open...
    assert.match(code, /\.task \{[\s\S]*await QuiverRoute\.untilSettled\(\)/);
    assert.match(code, /QuiverRouteDidChange"\)\)\) \{ _ in\n\s+Task \{/);
    // ...claimed once per route, starting from an empty stack once the pop has finished.
    assert.match(code, /guard QuiverRoute\.claim\("(sub-Sub|deep-\\\(rootName\))"\) else \{ return \}/);
    assert.match(code, /(path\.removeLast\(path\.count\)|quiverPath = NavigationPath\(\))\n\s+try\? await Task\.sleep\(nanoseconds: [\d_]+\)\n\s+await QuiverRoute\.untilStill\(\)/);
  }
  assert.match(QUIVER_ROUTE_STATE, /claimed\.insert\("\\\(index\)\|\\\(key\)"\)\.inserted/);
});
