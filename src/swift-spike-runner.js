/**
 * iOS screenshot pipeline using simctl launch-args navigation.
 *
 * Replaces the XCUITest-based crawlAndScreenshotIos() for prototypes that use
 * iOS 16+ NavigationStack(path:). ~18× faster: ~2s per route vs ~36s with XCUITest.
 *
 * Flow:
 *  1. Inject route-handler code into the prototype (idempotent, restored in finally)
 *  2. Build the app (app target only — no test target)
 *  3. Boot or verify a simulator
 *  4. Install the built app
 *  5. For each route: terminate → launch with -quiverRoute <route> → settle → screenshot
 *  6. Attach captured PNGs to graph nodes
 *  7. Cleanup (restore prototype files, uninstall app)
 */

const { execSync, spawnSync, spawn } = require("child_process");
const { globSync } = require("glob");
const path = require("path");
const { markCaptured, markFailed, markUnreachable } = require("./capture-status");
const fs = require("fs");
const {
  detectNavigationStackPattern,
  injectQuiverRouteHandler,
} = require("./swift-injector");
const { prepareBuildCopy, rebaseParsedViews } = require("./build-copy");
const { openScreenCache } = require("./screen-cache");

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * @param {object} graph - { nodes, edges }
 * @param {object[]} parsedViews - from parseSwiftProject
 * @param {object} options
 * @param {string} options.prototypePath
 * @param {string} options.outputDir
 * @param {number} [options.settleMs=1500] - ms to wait after launch before screenshot
 * @param {object} [options.overrides={}]  - per-node route overrides (currently unused)
 * @returns {object} graph with node.screenshot paths populated
 */
async function crawlAndScreenshotIosFast(graph, parsedViews, options) {
  const {
    prototypePath,
    outputDir,
    settleMs = 1500,
    // How long to wait for the injected QUIVER_READY line before falling back.
    readyTimeoutMs = 6000,
    // Longest to wait for the screen to stop changing once it's ready.
    stillMaxMs = 3000,
    // One launch for all routes (Phase 5.2); false for one launch each.
    batch = true,
    // Reuse cached screenshots of unchanged screens (Phase 5.4).
    screenCache = true,
    overrides = {},
  } = options;

  const screenshotsDir = path.join(outputDir, "screenshots");
  fs.mkdirSync(screenshotsDir, { recursive: true });

  // Stable DerivedData path per project — enables incremental builds across runs
  const projectSlug = path.basename(prototypePath).replace(/[^a-zA-Z0-9_-]/g, "-");
  const derivedDataPath = `/tmp/flow-map-derived-data-${projectSlug}`;

  // Sub-phases of "Screenshots" for the run's timings (src/phase-timer.js).
  const phase = (name) => { if (options.timer) options.timer.start(`Screenshots: ${name}`); };

  // 1. Inject route-handler code, into a kept copy of the prototype
  //    (src/build-copy.js), so the prototype itself is never changed.
  phase("inject");
  const work = prepareBuildCopy(prototypePath);
  const buildRoot = work.dir;
  console.log("   Injecting route-handler code...");
  const { cleanup, routePlan } = injectQuiverRouteHandler(
    graph, buildRoot, rebaseParsedViews(parsedViews, prototypePath, buildRoot),
  );

  let captured = 0;

  try {
    // 2. Find the Xcode project and build
    const xcodeProject = findXcodeProject(buildRoot);
    const isWorkspace = xcodeProject.endsWith(".xcworkspace");
    const projectFlag = isWorkspace ? "-workspace" : "-project";
    console.log(`   Xcode project: ${path.relative(buildRoot, xcodeProject)}`);

    const scheme = getScheme(xcodeProject, projectFlag);
    console.log(`   Scheme: ${scheme}`);

    // 3. Find/boot a simulator
    const simulator = findOrBootSimulator();
    console.log(`   Simulator: ${simulator.name} (${simulator.udid})`);

    // Deep-flow steps wait for the cover to open, then push: give them longer.
    const deepFlowRoutes = new Set(
      (routePlan.deepFlowHosts || []).flatMap((h) => h.steps.map((s) => s.route)),
    );
    if (deepFlowRoutes.size > 0) {
      console.log(`   ${deepFlowRoutes.size} route(s) are steps inside sheets or covers`);
    }

    const allJobs = [];
    for (const { route, nodeId } of routePlan.allRoutes) {
      const node = graph.nodes.find((n) => n.id === nodeId);
      if (!node) continue;
      allJobs.push({
        node,
        nodeId,
        // Apply override if present
        route: (overrides[nodeId] && overrides[nodeId].route) || route,
        deep: deepFlowRoutes.has(route),
      });
    }

    // Screens whose screenshot is in the cache (src/screen-cache.js) aren't
    // captured again. If they all are, there's nothing to build.
    const cache = openScreenCache({
      enabled: screenCache,
      platform: "ios",
      prototypePath,
      screenFiles: graph.nodes.map((n) => n.filePath),
      device: iosDeviceInfo(simulator),
      outputDir,
    });
    const routeFiles = routeFilesFor(graph, routePlan);
    const jobs = [];
    for (const job of allJobs) {
      if (cache) {
        job.cacheKey = cache.keyFor(routeFiles(job), job.route);
        const hit = cache.lookup(job.cacheKey);
        if (hit) {
          fs.copyFileSync(hit, path.join(screenshotsDir, `${sanitize(job.nodeId)}.png`));
          job.node.screenshot = `screenshots/${sanitize(job.nodeId)}.png`;
          markCaptured(job.node);
          captured++;
          continue;
        }
      }
      jobs.push(job);
    }
    if (cache) {
      console.log(`   ${cache.stats.hits} of ${allJobs.length} screenshot(s) from the cache${jobs.length === 0 ? ": nothing to build" : ""}`);
    }

    let bundleId = null;
    if (jobs.length > 0) {
      phase("build");
      console.log("   Building app (no test target)...");
      const buildResult = spawnSync(
        "xcodebuild",
        [
          "build",
          projectFlag,
          xcodeProject,
          "-scheme",
          scheme,
          "-destination",
          `platform=iOS Simulator,id=${simulator.udid}`,
          "-derivedDataPath",
          derivedDataPath,
          "-quiet",
        ],
        {
          cwd: buildRoot,
          timeout: 300_000,
          encoding: "utf-8",
          env: { ...process.env, DEVELOPER_DIR: findDeveloperDir() },
        },
      );

      if (buildResult.status !== 0) {
        const out = [buildResult.stdout, buildResult.stderr].filter(Boolean).join("\n");
        throw new Error(`xcodebuild build failed:\n${work.toOriginal(formatBuildError(out))}`);
      }

      // 4. Find the built .app and extract bundle ID
      const appPath = findBuiltApp(derivedDataPath);
      bundleId = extractBundleId(appPath);
      console.log(`   Bundle ID: ${bundleId}`);

      // 5. Install
      phase("install");
      run("xcrun", ["simctl", "install", simulator.udid, appPath]);
      console.log("   App installed");

      // 6. Screenshot loop
      const totalRoutes = allJobs.length;
      phase("capture");
      console.log(`   Capturing ${jobs.length} routes...`);
      const notReady = [];
      const waits = [];



      // Keep a screenshot (or the failure) for one job.
      function record(job, shot, ready, readyMs, stillMs) {
        if (ready === "timeout") notReady.push(job.route);
        waits.push({ route: job.route, readyMs, stillMs, shots: shot.shots });
        if (shot.ok) {
          job.node.screenshot = `screenshots/${sanitize(job.nodeId)}.png`;
          markCaptured(job.node);
          captured++;
          if (cache) cache.store(job.cacheKey, destFor(job));
        } else {
          console.warn(`   ⚠️  Screenshot failed for route "${job.route}"`);
          markFailed(job.node, "screenshot-failed", shot.error);
        }
      }
      const destFor = (job) => path.join(screenshotsDir, `${sanitize(job.nodeId)}.png`);
      // The app only signals once its animations have finished, so then one
      // screenshot is enough (each costs about half a second). Without the
      // signal, wait the old fixed time and then for a still screen.
      const shoot = (job, ready, waitedMs) => ready === "ready"
        ? screenshotWhenStill(simulator.udid, destFor(job), { maxWaitMs: 0 })
        : screenshotWhenStill(simulator.udid, destFor(job), { minWaitMs: Math.max(0, settleMs - waitedMs), maxWaitMs: stillMaxMs });

      // One launch for every route (QuiverRoute.runBatch in the injected code).
      // Whatever it doesn't reach goes through one launch per route below.
      // Only routes made of pushes are batched. One that opens a sheet or
      // cover, or goes on inside one, gets a launch of its own: resetting the
      // navigation path doesn't reliably close a sheet, and what's left open
      // breaks the routes after it.
      const modalPrefixes = routePlan.sheetRoutes.map((r) => r.route);
      // The home route is the empty path, which a prototype may react to (by
      // moving a story on, say), so it gets a launch of its own too.
      const opensModal = (job) => job.route === "home" ||
        modalPrefixes.some((m) => job.route === m || job.route.startsWith(m + "/"));
      let remaining = jobs;
      if (batch && jobs.length > 0) {
        const pushJobs = jobs.filter((j) => !opensModal(j));
        const left = pushJobs.length > 0
          ? await captureBatch({ udid: simulator.udid, bundleId, jobs: pushJobs, readyTimeoutMs, shoot, record })
          : [];
        remaining = [...left, ...jobs.filter(opensModal)];
        console.log(`   ${pushJobs.length - left.length} route(s) in one launch, ${remaining.length} with a launch each (home, and routes that open a sheet or cover)`);
      }

      for (const job of remaining) {
        // Terminate any running instance
        spawnSync("xcrun", ["simctl", "terminate", simulator.udid, bundleId], {
          encoding: "utf-8",
        });

        // Launch with the route, streaming the app's stdout, and wait for the
        // injected code to print QUIVER_READY after its last navigation step.
        const t0 = Date.now();
        const launch = launchWithConsole(simulator.udid, bundleId, ["-quiverRoute", job.route]);
        const ready = await launch.waitForReady(readyTimeoutMs + (job.deep ? 1500 : 0));
        const t1 = Date.now();
        if (ready === "exited") {
          const why = launch.output().slice(-500);
          console.warn(`   ⚠️  Launch failed for route "${job.route}": ${why}`);
          markFailed(job.node, "launch-failed", why);
          launch.stop();
          continue;
        }
        const shot = await shoot(job, ready, t1 - t0);
        launch.stop();
        record(job, shot, ready, t1 - t0, Date.now() - t1);
      }

      console.log(`   Captured ${captured} of ${totalRoutes} routes`);
      if (waits.length > 0) {
        // Where the capture time goes, to tune the waits (Phase 5).
        const avg = (k) => (waits.reduce((a, w) => a + w[k], 0) / waits.length / 1000).toFixed(2);
        const slowest = [...waits].sort((a, b) => b.readyMs + b.stillMs - a.readyMs - a.stillMs).slice(0, 3)
          .map((w) => `${w.route} ${((w.readyMs + w.stillMs) / 1000).toFixed(1)}s`).join(", ");
        console.log(`   Per route, on average: ${avg("readyMs")}s to ready, ${avg("stillMs")}s to a still screen, ${(waits.reduce((a, w) => a + w.shots, 0) / waits.length).toFixed(1)} screenshots. Slowest: ${slowest}`);
      }
      if (notReady.length > 0) {
        console.log(`   ${notReady.length} route(s) never signalled ready, so Quiver waited for the screen to stop changing instead: ${notReady.slice(0, 5).join(", ")}${notReady.length > 5 ? ", …" : ""}`);
      }
    }
    phase("finish");

    // Mark native screens that ended up without a screenshot so the map can show
    // them as deliberately "not captured" rather than mysteriously blank. We
    // distinguish screens the route plan never reached (e.g. steps deep inside a
    // NavigationLink chain the launch-args path can't drive) from ones it tried
    // but failed to capture at runtime.
    const plannedNodeIds = new Set();
    for (const r of routePlan.allRoutes) plannedNodeIds.add(r.nodeId);
    for (const r of routePlan.sheetRoutes) plannedNodeIds.add(r.nodeId);
    let unreached = 0;
    for (const node of graph.nodes) {
      if (node.screenshot || node.type !== "screen") continue;
      if (!node.captureStatus) {
        if (plannedNodeIds.has(node.id)) markFailed(node, "screenshot-failed");
        else markUnreachable(node, "no-route");
      }
      unreached++;
    }
    if (unreached > 0) {
      console.log(`   ${unreached} native screen(s) not captured (marked on the map)`);
    }

    // 7. Uninstall
    try {
      if (bundleId) run("xcrun", ["simctl", "uninstall", simulator.udid, bundleId]);
    } catch {
      // non-fatal
    }
  } finally {
    cleanup();
  }

  return graph;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Launch the app with -quiverRoute, streaming its stdout through
 * `simctl launch --console-pty`. waitForReady resolves "ready" when the
 * injected code prints QUIVER_READY, "exited" if the launch ends first (it
 * failed, or the app crashed), or "timeout". stop() ends the console stream;
 * the app itself is terminated before the next launch.
 */
function launchWithConsole(udid, bundleId, appArgs) {
  const child = spawn(
    "xcrun",
    ["simctl", "launch", "--console-pty", udid, bundleId, ...appArgs],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  let exited = false;
  const waiters = new Set();
  const settle = () => { for (const w of waiters) w(); };
  child.stdout.on("data", (d) => { out += d; settle(); });
  child.stderr.on("data", (d) => { out += d; });
  child.on("exit", () => { exited = true; settle(); });
  child.on("error", () => { exited = true; settle(); });
  // Resolves "found" once pattern matches the output so far, "exited" if
  // the launch ends first, or "timeout".
  function waitFor(pattern, timeoutMs) {
    return new Promise((resolve) => {
      const check = () => {
        if (pattern.test(out)) return done("found");
        if (exited) return done("exited");
      };
      const timer = setTimeout(() => done("timeout"), timeoutMs);
      function done(result) {
        clearTimeout(timer);
        waiters.delete(check);
        resolve(result);
      }
      waiters.add(check);
      check();
    });
  }
  return {
    waitFor,
    waitForReady(timeoutMs) {
      return new Promise((resolve) => {
        const check = () => {
          if (out.includes("QUIVER_READY")) return done("ready");
          if (exited) return done("exited");
        };
        const timer = setTimeout(() => done("timeout"), timeoutMs);
        function done(result) {
          clearTimeout(timer);
          waiters.delete(check);
          resolve(result);
        }
        waiters.add(check);
        check();
      });
    },
    output: () => out,
    stop() { if (!exited) child.kill(); },
  };
}

/**
 * What about the simulator changes how a screen looks, for the screenshot
 * cache: the device type, the iOS version, light or dark, and text size.
 */
function iosDeviceInfo(simulator) {
  const ui = (what) => {
    const r = spawnSync("xcrun", ["simctl", "ui", simulator.udid, what], { encoding: "utf-8", timeout: 10_000 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  return {
    model: simulator.deviceTypeIdentifier || simulator.name,
    runtime: simulator.runtime || null,
    appearance: ui("appearance"),
    contentSize: ui("content_size"),
  };
}

/**
 * For the screenshot cache: a job's screen's source file, and those of the
 * screens on its route (a pushed screen shows its parent's title in the back
 * button, say). Route prefixes are looked up in the route plan.
 */
function routeFilesFor(graph, routePlan) {
  const fileOf = new Map(graph.nodes.map((n) => [n.id, n.filePath]));
  const nodeOfRoute = new Map();
  for (const r of [...routePlan.allRoutes, ...(routePlan.sheetRoutes || [])]) {
    if (!nodeOfRoute.has(r.route)) nodeOfRoute.set(r.route, r.nodeId);
  }
  return (job) => {
    const files = [fileOf.get(job.nodeId)];
    const segments = job.route.split("/");
    for (let i = 1; i < segments.length; i++) {
      const prefix = segments.slice(0, i).join("/");
      const id = nodeOfRoute.get(prefix) || segments[i - 1];
      files.push(fileOf.get(id));
    }
    return files.filter(Boolean);
  };
}

/**
 * Capture every job in one launch: the injected QuiverRoute.runBatch works
 * through the routes in quiver-routes.txt (written to the app's tmp folder),
 * printing QUIVER_START|<i> and, once the screen is ready, QUIVER_READY|<i>.
 * After each screenshot this creates quiver-ack-<i> there, and the app moves
 * on. If the app stops (a crash) or stalls, that route is marked failed and
 * the app is relaunched from the next one. Returns the jobs it never reached:
 * all of them if batch mode didn't start, as with code injected before it.
 */
async function captureBatch({ udid, bundleId, jobs, readyTimeoutMs, shoot, record, startTimeoutMs = 20_000, relaunches = 5 }) {
  const dataDir = spawnSync("xcrun", ["simctl", "get_app_container", udid, bundleId, "data"], { encoding: "utf-8" }).stdout.trim();
  if (!dataDir) return jobs;
  const tmp = path.join(dataDir, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  for (const f of fs.readdirSync(tmp)) if (f.startsWith("quiver-ack-")) fs.rmSync(path.join(tmp, f));
  fs.writeFileSync(path.join(tmp, "quiver-routes.txt"), jobs.map((j) => j.route).join("\n"));

  let next = 0;
  let started = false;
  for (let attempt = 0; attempt <= relaunches && next < jobs.length; attempt++) {
    spawnSync("xcrun", ["simctl", "terminate", udid, bundleId], { encoding: "utf-8" });
    const launch = launchWithConsole(udid, bundleId, ["-quiverBatch", "-quiverStart", String(next)]);
    let i = next;
    for (; i < jobs.length; i++) {
      const job = jobs[i];
      const t0 = Date.now();
      // The first route waits for the launch too.
      const start = await launch.waitFor(new RegExp(`QUIVER_START\\|${i}\\r?\\n`), i === next ? startTimeoutMs : 5000);
      if (start !== "found") break;
      started = true;
      const ready = await launch.waitFor(new RegExp(`QUIVER_READY\\|${i}\\r?\\n`), readyTimeoutMs + (job.deep ? 1500 : 0));
      if (ready === "exited") break;
      const t1 = Date.now();
      const shot = await shoot(job, ready === "found" ? "ready" : "timeout", t1 - t0);
      record(job, shot, ready === "found" ? "ready" : "timeout", t1 - t0, Date.now() - t1);
      fs.writeFileSync(path.join(tmp, `quiver-ack-${i}`), "");
    }
    launch.stop();
    if (!started) return jobs.slice(next);
    if (i >= jobs.length) { next = i; break; }
    // The app stopped or stalled on route i: mark it and carry on after it.
    const why = launch.output().slice(-300);
    console.warn(`   ⚠️  The app stopped on route "${jobs[i].route}"; relaunching from the next one`);
    markFailed(jobs[i].node, "launch-failed", why);
    next = i + 1;
  }
  spawnSync("xcrun", ["simctl", "terminate", udid, bundleId], { encoding: "utf-8" });
  return jobs.slice(next);
}

/**
 * Take screenshots until two in a row are identical, then keep the last at
 * destFile. Gives up waiting after maxWaitMs and keeps the latest. Each
 * screenshot takes a couple of hundred milliseconds, which spaces them out.
 */
async function screenshotWhenStill(udid, destFile, { minWaitMs = 0, maxWaitMs = 3000 } = {}) {
  if (minWaitMs > 0) await sleep(minWaitMs);
  const tmp = `${destFile}.still.png`;
  const deadline = Date.now() + maxWaitMs;
  let previous = null;
  let error = "";
  let shots = 0;
  for (;;) {
    shots++;
    const r = spawnSync("xcrun", ["simctl", "io", udid, "screenshot", tmp], {
      encoding: "utf-8",
      timeout: 10_000,
    });
    const current = r.status === 0 && fs.existsSync(tmp) ? fs.readFileSync(tmp) : null;
    if (!current || current.length === 0) {
      error = r.stderr || "empty screenshot";
    } else {
      if (previous && previous.equals(current)) break;
      previous = current;
    }
    if (Date.now() >= deadline) break;
    await sleep(100);
  }
  if (fs.existsSync(tmp)) fs.rmSync(tmp);
  if (!previous) return { ok: false, error, shots };
  fs.writeFileSync(destFile, previous);
  return { ok: true, shots };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pull the meaningful diagnostics out of xcodebuild output. A failing build's
 * last lines are usually a wall of linker `-o`/`-index-unit-output-path` args,
 * so a plain tail-slice hides the actual `error:`. Collect every `error:` line
 * (Swift/clang/linker) plus its trailing context (the source line + caret, or
 * `note:` lines), and fall back to a tail-slice only if none are found.
 */
function formatBuildError(out) {
  const lines = out.split("\n");
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/(^|:\s|\s)error:/.test(line) || /^(ld|clang|Undefined symbols|duplicate symbol)\b/.test(line)) {
      kept.push(line);
      // Include up to 3 following context lines (source snippet, caret, notes)
      // until the next blank line or the next diagnostic.
      for (let j = i + 1; j < Math.min(i + 4, lines.length); j++) {
        if (lines[j].trim() === "" || /(^|:\s|\s)(error|warning):/.test(lines[j])) break;
        kept.push(lines[j]);
      }
    }
  }
  if (kept.length === 0) return out.slice(-3000);
  // De-dupe consecutive repeats (xcodebuild prints some diagnostics twice) and cap length.
  const deduped = kept.filter((l, idx) => l !== kept[idx - 1]);
  return deduped.join("\n").slice(-4000);
}

function sanitize(id) {
  return String(id).replace(/[^a-zA-Z0-9]/g, "_").slice(0, 200);
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, { encoding: "utf-8", timeout: 60_000 });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

function findDeveloperDir() {
  const xcodePath = "/Applications/Xcode.app/Contents/Developer";
  if (fs.existsSync(xcodePath)) return xcodePath;
  try {
    const sel = execSync("xcode-select -p", { encoding: "utf-8" }).trim();
    if (sel && fs.existsSync(sel)) return sel;
  } catch {}
  throw new Error("Xcode not found. Install Xcode from the Mac App Store.");
}

function findXcodeProject(prototypePath) {
  const workspaces = globSync("*.xcworkspace", { cwd: prototypePath, absolute: true })
    .filter((w) => !w.includes(".xcodeproj/"));
  if (workspaces.length > 0) return workspaces[0];

  // A .xcodeproj folder with no project file (left behind by Xcode user
  // state after a project is removed) can't be built, so skip it.
  const projects = globSync("*.xcodeproj", { cwd: prototypePath, absolute: true })
    .sort()
    .filter((p) => fs.existsSync(path.join(p, "project.pbxproj")) || fs.existsSync(path.join(p, "project.xcproj")));
  if (projects.length > 0) return projects[0];

  throw new Error(`No Xcode project found in ${prototypePath}`);
}

function getScheme(xcodeProject, projectFlag) {
  const developerDir = findDeveloperDir();
  let out;
  try {
    out = execSync(`xcodebuild -list ${projectFlag} "${xcodeProject}" 2>&1`, {
      env: { ...process.env, DEVELOPER_DIR: developerDir },
      encoding: "utf-8",
      timeout: 30_000,
    });
  } catch (err) {
    throw new Error(`xcodebuild -list failed: ${err.message}`);
  }
  const match = out.match(/Schemes:\n([\s\S]*?)(\n\s*\n|$)/);
  const schemes = match
    ? match[1].split("\n").map((l) => l.trim()).filter(Boolean)
    : [];
  if (schemes.length === 0) throw new Error("No schemes found in Xcode project");
  // Prefer a scheme that matches the project name (not UITest or other variants)
  const nonTest = schemes.find((s) => !s.toLowerCase().includes("uitest")) || schemes[0];
  return nonTest;
}

function findOrBootSimulator() {
  const developerDir = findDeveloperDir();
  let devicesJson;
  try {
    devicesJson = execSync("xcrun simctl list devices available --json 2>/dev/null", {
      env: { ...process.env, DEVELOPER_DIR: developerDir },
      encoding: "utf-8",
      timeout: 15_000,
    });
  } catch {
    throw new Error("xcrun simctl failed. Ensure Xcode and iOS Simulator are installed.");
  }

  const { devices } = JSON.parse(devicesJson);
  const iosRuntimes = Object.entries(devices)
    .filter(([k]) => k.toLowerCase().includes("ios"))
    .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }));

  // Prefer already-booted iPhone
  for (const [runtime, list] of iosRuntimes) {
    const booted = list.find((d) => d.state === "Booted" && d.name.includes("iPhone") && d.isAvailable);
    if (booted) return { ...booted, runtime };
  }

  // Boot the newest available iPhone
  for (const [runtime, list] of iosRuntimes) {
    const available = list.find((d) => d.name.includes("iPhone") && d.isAvailable);
    if (available) {
      console.log(`   Booting simulator ${available.name}...`);
      spawnSync("xcrun", ["simctl", "boot", available.udid], { encoding: "utf-8", timeout: 60_000 });
      spawnSync("xcrun", ["simctl", "bootstatus", available.udid, "-b"], { encoding: "utf-8", timeout: 120_000 });
      return { ...available, runtime, state: "Booted" };
    }
  }

  throw new Error("No available iPhone simulator found. Open Xcode → Platforms and install an iOS Simulator.");
}

function findBuiltApp(derivedDataPath) {
  const apps = globSync("Build/Products/Debug-iphonesimulator/*.app", {
    cwd: derivedDataPath,
    absolute: true,
  }).filter((p) => {
    const name = path.basename(p);
    return !name.endsWith(".appex") && !name.includes("UITests") && !name.includes("Tests-Runner");
  });

  if (apps.length > 0) return apps[0];
  throw new Error(`No built .app found in ${derivedDataPath}/Build/Products/Debug-iphonesimulator/`);
}

function extractBundleId(appPath) {
  try {
    return execSync(`plutil -extract CFBundleIdentifier raw "${appPath}/Info.plist"`, {
      encoding: "utf-8",
    }).trim();
  } catch (err) {
    throw new Error(`Could not extract bundle ID from ${appPath}: ${err.message}`);
  }
}

module.exports = {
  launchWithConsole,
  routeFilesFor,
  captureBatch,
  screenshotWhenStill,
  crawlAndScreenshotIosFast,
  detectNavigationStackPattern,
  // Shared host-side helpers reused by the iOS recorder (src/ios-recorder.js).
  findXcodeProject,
  getScheme,
  findOrBootSimulator,
  findBuiltApp,
  extractBundleId,
  findDeveloperDir,
  formatBuildError,
  sanitize,
  run,
};
