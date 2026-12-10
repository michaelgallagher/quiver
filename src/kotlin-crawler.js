const { execSync, spawnSync } = require("child_process");
const { globSync } = require("glob");
const path = require("path");
const fs = require("fs");
const { generateAndroidTest, planAndroidTests, sanitizeFilename } = require("./android-test-generator");
const { markCaptured, markFailed, markUnreachable } = require("./capture-status");
const { prepareBuildCopy, isInside } = require("./build-copy");
const { openScreenCache } = require("./screen-cache");

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Capture screenshots of every reachable Compose screen by:
 *  1. Finding the Gradle app module, MainActivity, and a running device.
 *  2. Generating a temporary QuiverCapture.kt that navigates each screen
 *     programmatically via TestHooks.navController and captures via Compose.
 *  3. Auto-injecting TestHooks.kt + a LaunchedEffect hook into AppNavigation.kt
 *     if the prototype doesn't already have them.
 *  4. Building, installing, instrumenting, pulling PNGs off the device,
 *     uninstalling. This sequence is used instead of connectedDebugAndroidTest
 *     because that gradle task uninstalls before we can pull screenshots.
 *  5. Restoring all injected files and animation settings in a finally block.
 *
 * @returns The graph with node.screenshot paths set where captures succeeded.
 */
async function crawlAndScreenshotAndroid(graph, options) {
  const { prototypePath, outputDir, overrides } = options;
  // Sub-phases of "Screenshots" for the run's timings (src/phase-timer.js).
  const phase = (name) => { if (options.timer) options.timer.start(`Screenshots: ${name}`); };

  // 1. Locate app module + gradle project root, then use the same ones in a
  //    kept copy of the prototype (src/build-copy.js), so the prototype
  //    itself is never changed.
  const found = findAppModule(prototypePath);
  console.log(`   App module: ${path.relative(prototypePath, found.dir)}`);
  const work = buildCopyFor(prototypePath, found);
  const appModule = { dir: work.rebase(found.dir), projectRoot: work.rebase(found.projectRoot) };

  // 2. Extract metadata (package + main activity)
  const metadata = extractProjectMetadata(appModule);
  console.log(`   Package: ${metadata.packageName}`);
  if (metadata.applicationId !== metadata.packageName) {
    console.log(`   Application ID: ${metadata.applicationId}`);
  }
  console.log(`   MainActivity: ${metadata.mainActivityClass}`);

  // 3. Find a running adb device
  const device = findDevice();
  console.log(`   Device: ${device}`);

  // 4. Screens whose screenshot is in the cache (src/screen-cache.js) aren't
  //    captured again; they're copied into the output now, and step 12 picks
  //    them up with the rest. If they all are, there's nothing to build.
  const screenshotsDir = path.join(outputDir, "screenshots");
  fs.mkdirSync(screenshotsDir, { recursive: true });
  const plan = planAndroidTests(graph, overrides || {});
  const cache = openScreenCache({
    enabled: options.screenCache !== false,
    platform: "android",
    prototypePath,
    screenFiles: graph.nodes.map((n) => n.filePath),
    device: androidDeviceInfo(device),
    outputDir,
  });
  const fileOf = new Map(graph.nodes.map((n) => [n.id, n.filePath]));
  const cacheKeys = new Map();
  const toCapture = new Set();
  for (const t of plan.tests) {
    if (!cache) { toCapture.add(t.id); continue; }
    const key = cache.keyFor([fileOf.get(t.id)].filter(Boolean), t.route);
    cacheKeys.set(t.id, key);
    const hit = cache.lookup(key);
    if (hit) fs.copyFileSync(hit, path.join(screenshotsDir, `${sanitizeFilename(t.id)}.png`));
    else toCapture.add(t.id);
  }
  if (cache) {
    console.log(`   ${cache.stats.hits} of ${plan.tests.length} screenshot(s) from the cache${toCapture.size === 0 && plan.tests.length > 0 ? ": nothing to build" : ""}`);
  }
  if (plan.tests.length === 0) {
    console.log("   No navigable screens found — skipping screenshots");
    return graph;
  }
  if (toCapture.size === 0) {
    attachScreenshots(graph, plan, screenshotsDir);
    return graph;
  }

  const testContent = generateAndroidTest(
    graph,
    metadata.packageName,
    metadata.mainActivityClass,
    overrides || {},
    { only: toCapture },
  );

  const methodCount = (testContent.match(/@Test/g) || []).length;
  console.log(`   Generated ${methodCount} screenshot tests`);

  fs.mkdirSync(outputDir, { recursive: true });
  const debugLogPath = path.join(outputDir, "generated-android-test.kt");
  fs.writeFileSync(debugLogPath, testContent, "utf-8");
  console.log(`   Generated test written to: ${path.relative(process.cwd(), debugLogPath)}`);

  // 5. Inject files (track so we can restore)
  const injections = injectFiles(appModule, metadata, testContent);

  // 6. Disable animations (track for restore)
  const animOriginals = disableAnimations(device);

  let captured = 0;
  try {
    // 7. Build APKs
    phase("build");
    console.log("   Building APKs (this may take a few minutes)...");
    const gradlew = path.join(appModule.projectRoot, getGradlewName());
    const buildResult = spawnSync(
      gradlew,
      [":app:assembleDebug", ":app:assembleDebugAndroidTest"],
      {
        cwd: appModule.projectRoot,
        timeout: 600_000,
        encoding: "utf-8",
        env: envWithJavaHome(),
      },
    );
    if (buildResult.status !== 0) {
      const out = [buildResult.stdout, buildResult.stderr].filter(Boolean).join("\n");
      throw new Error(`Gradle build failed (status ${buildResult.status}):\n${work.toOriginal(out.slice(-3000))}`);
    }

    // 8. Locate APKs
    const appApk = findApk(appModule, "debug", { test: false });
    const testApk = findApk(appModule, "debug", { test: true });
    console.log(`   App APK:  ${path.relative(work.dir, appApk)}`);
    console.log(`   Test APK: ${path.relative(work.dir, testApk)}`);

    // 9. Install
    phase("install");
    adb(device, "install", "-r", "-t", appApk);
    adb(device, "install", "-r", "-t", testApk);

    // 10. Run instrumentation (uses applicationId — that's what the test APK targets)
    phase("capture");
    console.log("   Running instrumented tests...");
    const instrumentResult = runInstrumentation(device, metadata.applicationId, metadata.packageName);

    // Surface flow-map log lines
    const diagLines = (instrumentResult.stdout || "")
      .split("\n")
      .filter((l) => l.includes("QuiverCapture"));
    // Keep the whole output, and show why the first failing test failed:
    // the "Error in testX" lines alone don't say.
    const instrumentLog = path.join(outputDir, "android-instrumentation.log");
    fs.writeFileSync(instrumentLog, instrumentResult.stdout || "", "utf-8");
    const firstError = firstInstrumentationError(instrumentResult.stdout || "");
    if (firstError) {
      console.log(`   First test error: ${firstError}`);
      console.log(`   Full test output: ${instrumentLog}`);
    }
    if (diagLines.length > 0) {
      console.log("   Test output highlights:");
      diagLines.slice(0, 10).forEach((l) => console.log(`     ${l.trim()}`));
    }

    // 11. Pull screenshots off the device before uninstall wipes them
    phase("finish");
    const deviceDir = `/sdcard/Android/data/${metadata.applicationId}/cache/flow-map/`;
    spawnSync("adb", ["-s", device, "pull", deviceDir, screenshotsDir], {
      encoding: "utf-8",
    });

    // Pull puts files in screenshots/flow-map/ — flatten
    const pulledDir = path.join(screenshotsDir, "flow-map");
    if (fs.existsSync(pulledDir)) {
      for (const f of fs.readdirSync(pulledDir)) {
        fs.renameSync(path.join(pulledDir, f), path.join(screenshotsDir, f));
      }
      fs.rmdirSync(pulledDir);
    }

    // 12. Keep the new screenshots in the cache, then attach them all.
    if (cache) {
      for (const id of toCapture) {
        const png = path.join(screenshotsDir, `${sanitizeFilename(id)}.png`);
        if (fs.existsSync(png)) cache.store(cacheKeys.get(id), png);
      }
    }
    captured = attachScreenshots(graph, plan, screenshotsDir);
    console.log(`   Captured ${captured} of ${plan.tests.length} screens`);
  } finally {
    // 13. Uninstall (best-effort) — by applicationId, which is what's installed
    try { adb(device, "uninstall", `${metadata.applicationId}.test`); } catch {}
    try { adb(device, "uninstall", metadata.applicationId); } catch {}

    // 14. Restore animations
    restoreAnimations(device, animOriginals);

    // 15. Restore injected files (reverse order)
    for (const injection of injections.reverse()) {
      try {
        if (injection.type === "create") {
          if (fs.existsSync(injection.path)) fs.unlinkSync(injection.path);
        } else if (injection.type === "modify") {
          fs.writeFileSync(injection.path, injection.original);
        }
      } catch (err) {
        console.warn(`   ⚠️  Failed to restore ${injection.path}: ${err.message}`);
      }
    }
  }

  return graph;
}

/**
 * Attach screenshots to graph nodes, and record why each missing screen is
 * missing: skipped when the test was written, or no screenshot came back.
 * Returns how many screens have a screenshot.
 */
function attachScreenshots(graph, plan, screenshotsDir) {
  let captured = 0;
  const tested = new Set(plan.tests.map((t) => t.id));
  const guessedBy = new Map(plan.tests.filter((t) => t.guessed).map((t) => [t.id, t]));
  const skippedBy = new Map(plan.skipped.map((s) => [s.id, s]));
  for (const node of graph.nodes) {
    if (node.type !== "screen") continue;
    const filename = `${sanitizeFilename(node.id)}.png`;
    const filePath = path.join(screenshotsDir, filename);
    if (fs.existsSync(filePath)) {
      node.screenshot = `screenshots/${filename}`;
      if (guessedBy.has(node.id)) {
        // Captured, but on a made-up ID: the screen may show no record or
        // the wrong one. Set a real one with overrides.<id>.params.
        const t = guessedBy.get(node.id);
        markCaptured(node, "guessed-params",
          `${t.guessed.map((g) => `${g.name} = ${g.value}`).join(", ")} (route ${t.route})`);
      } else {
        markCaptured(node);
      }
      captured++;
    } else if (skippedBy.has(node.id)) {
      markUnreachable(node, skippedBy.get(node.id).code, skippedBy.get(node.id).reason);
    } else if (tested.has(node.id)) {
      markFailed(node, "not-captured-on-device");
    }
  }
  return captured;
}

/**
 * What about the device changes how a screen looks, for the screenshot
 * cache: model, Android version, screen size and density, font scale and
 * dark mode.
 */
function androidDeviceInfo(device) {
  const sh = (cmd) => {
    const r = spawnSync("adb", ["-s", device, "shell", cmd], { encoding: "utf-8", timeout: 10_000 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  return {
    model: sh("getprop ro.product.model"),
    release: sh("getprop ro.build.version.release"),
    sdk: sh("getprop ro.build.version.sdk"),
    size: sh("wm size"),
    density: sh("wm density"),
    fontScale: sh("settings get system font_scale"),
    night: sh("cmd uimode night"),
  };
}

// ---------------------------------------------------------------------------
// Module / gradle discovery
// ---------------------------------------------------------------------------

/**
 * Find the Android application module (contains the android.application plugin).
 * Returns { dir, projectRoot }.
 *
 * @param {string} prototypePath
 * @param {string} [moduleHint] - case-insensitive substring; when a project has
 *   several application modules, selects the one whose gradle-file path matches
 *   (e.g. "demonhsapp2"). Errors with the available list if it matches none.
 */
/**
 * The build copy for an Android prototype. Gradle runs from the project root
 * (where gradlew is), so build in place if that's above the prototype folder.
 */
function buildCopyFor(prototypePath, appModule) {
  return prepareBuildCopy(prototypePath, {
    inPlaceReason: isInside(appModule.projectRoot, prototypePath)
      ? undefined
      : `its Gradle project root (${appModule.projectRoot}) is outside it`,
  });
}

function findAppModule(prototypePath, moduleHint) {
  // Find all build.gradle / build.gradle.kts files
  const gradleFiles = globSync("**/build.gradle*", {
    cwd: prototypePath,
    absolute: true,
    ignore: ["**/node_modules/**", "**/build/**"],
  });

  // Match the android.application plugin being APPLIED (not declared with `apply false`).
  // Root project gradle files typically use `alias(...) apply false`, which should be skipped.
  let candidates = gradleFiles.filter((f) => {
    try {
      const content = fs.readFileSync(f, "utf-8");
      const lines = content.split("\n");
      return lines.some((line) => {
        const matches = /(?:id\s*\(\s*["']com\.android\.application["']|alias\s*\(\s*libs\.plugins\.android\.application)/.test(line);
        return matches && !/\bapply\s+false\b/.test(line);
      });
    } catch {
      return false;
    }
  });

  if (candidates.length === 0) {
    throw new Error(
      `No Android application module found in ${prototypePath}. ` +
        "Looked for build.gradle[.kts] with the com.android.application plugin.",
    );
  }

  // Narrow to a specific module when a hint is given (handles multi-app repos).
  if (moduleHint) {
    const hint = moduleHint.toLowerCase();
    const matched = candidates.filter((f) =>
      f.toLowerCase().includes(hint),
    );
    if (matched.length === 0) {
      const available = candidates
        .map((f) => path.relative(prototypePath, path.dirname(f)))
        .join(", ");
      throw new Error(
        `No application module matched --module "${moduleHint}". Available: ${available}`,
      );
    }
    candidates = matched;
  }

  if (candidates.length > 1) {
    const chosen = path.relative(prototypePath, path.dirname(candidates[0]));
    console.warn(
      `   ⚠️  Multiple Android application modules found; using ${chosen}. ` +
        `Pass --module <name> to pick another.`,
    );
  }

  const dir = path.dirname(candidates[0]);

  // Walk up looking for gradlew (the project root)
  let projectRoot = dir;
  while (projectRoot !== path.dirname(projectRoot)) {
    if (fs.existsSync(path.join(projectRoot, "gradlew"))) break;
    projectRoot = path.dirname(projectRoot);
  }

  if (!fs.existsSync(path.join(projectRoot, "gradlew"))) {
    throw new Error(
      `Could not locate gradlew walking up from ${dir}. Is this a Gradle project?`,
    );
  }

  return { dir, projectRoot };
}

/**
 * Parse metadata from the module. Returns:
 *   - packageName: namespace (Kotlin package for source files)
 *   - applicationId: runtime install identity (defaults to namespace if absent)
 *   - mainActivityClass / mainActivitySimpleName: launcher activity
 *
 * Note: `namespace` and `applicationId` are often the same but can diverge.
 * `namespace` is for code paths (imports, src dirs, generated test source).
 * `applicationId` is what the OS sees: `pm install`, `/sdcard/Android/data/<appId>/`,
 * and the instrumentation target `<appId>.test/<runner>`.
 */
function extractProjectMetadata(appModule) {
  // 1. Parse namespace + applicationId from build.gradle(.kts)
  const gradleKts = path.join(appModule.dir, "build.gradle.kts");
  const gradleGroovy = path.join(appModule.dir, "build.gradle");
  const gradlePath = fs.existsSync(gradleKts) ? gradleKts : gradleGroovy;
  const gradleSrc = fs.readFileSync(gradlePath, "utf-8");
  const nsMatch = gradleSrc.match(/namespace\s*=\s*["']([^"']+)["']/);
  if (!nsMatch) {
    throw new Error(`Could not find 'namespace' in ${gradlePath}`);
  }
  const packageName = nsMatch[1];
  const appIdMatch = gradleSrc.match(/applicationId\s*=\s*["']([^"']+)["']/);
  const applicationId = appIdMatch ? appIdMatch[1] : packageName;

  // 2. Find MAIN activity in AndroidManifest.xml
  const manifestPath = path.join(appModule.dir, "src/main/AndroidManifest.xml");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`AndroidManifest.xml not found at ${manifestPath}`);
  }
  const manifestSrc = fs.readFileSync(manifestPath, "utf-8");

  // Find the <activity> element containing an intent-filter with action.MAIN
  const activityRe = /<activity\b([^>]*)>([\s\S]*?)<\/activity>/g;
  let m, mainActivityRaw = null;
  while ((m = activityRe.exec(manifestSrc)) !== null) {
    if (m[2].includes("android.intent.action.MAIN")) {
      const nameMatch = m[1].match(/android:name\s*=\s*"([^"]+)"/);
      if (nameMatch) { mainActivityRaw = nameMatch[1]; break; }
    }
  }
  if (!mainActivityRaw) {
    throw new Error("Could not find MAIN activity in AndroidManifest.xml");
  }

  // Resolve relative class name: ".MainActivity" → "<pkg>.MainActivity"
  // Activity classes live under the namespace (not applicationId).
  const mainActivityClass = mainActivityRaw.startsWith(".")
    ? packageName + mainActivityRaw
    : mainActivityRaw.includes(".")
      ? mainActivityRaw
      : `${packageName}.${mainActivityRaw}`;

  const mainActivitySimpleName = mainActivityClass.split(".").pop();

  return { packageName, applicationId, mainActivityClass, mainActivitySimpleName };
}

function getGradlewName() {
  return process.platform === "win32" ? "gradlew.bat" : "gradlew";
}

function findApk(appModule, buildType, { test }) {
  const subpath = test
    ? `build/outputs/apk/androidTest/${buildType}`
    : `build/outputs/apk/${buildType}`;
  const dir = path.join(appModule.dir, subpath);
  const apks = globSync("*.apk", { cwd: dir, absolute: true });
  if (apks.length === 0) {
    throw new Error(`No APK found in ${dir}`);
  }
  return apks[0];
}

// ---------------------------------------------------------------------------
// Device / adb
// ---------------------------------------------------------------------------

function findDevice() {
  const requested = process.env.ANDROID_SERIAL;
  const attached = listAllDevices();
  const choice = chooseDevice(attached, requested);
  if (choice.serial) {
    if (choice.note) console.log(`   ${choice.note}`);
    return choice.serial;
  }
  if (choice.error) throw new Error(choice.error);

  // Nothing usable attached: boot an emulator, and use the one we booted.
  const serial = bootEmulator(attached);
  if (!serial) {
    throw new Error(
      "No Android device attached and no emulator could be started. Boot an emulator or plug in a device and try again.",
    );
  }
  return serial;
}

/**
 * Pick a device from `adb devices` entries. Returns { serial, note } to use
 * one, { error } when ANDROID_SERIAL can't be met, or {} when there's nothing
 * usable and an emulator should be booted.
 */
function chooseDevice(attached, requested) {
  const ready = attached.filter((d) => d.state === "device");
  if (requested) {
    const match = attached.find((d) => d.serial === requested);
    if (match && match.state === "device") return { serial: match.serial };
    if (match) {
      return {
        error: `ANDROID_SERIAL=${requested} is attached but ${match.state}${match.state === "unauthorized" ? " (accept the USB debugging prompt on the device)" : ""}.`,
      };
    }
    return {
      error: attached.length
        ? `ANDROID_SERIAL=${requested} not found among attached devices: ${attached.map((d) => `${d.serial} (${d.state})`).join(", ")}`
        : `ANDROID_SERIAL=${requested} requested but no devices are attached.`,
    };
  }
  if (ready.length === 0) return {};
  if (ready.length > 1) {
    return {
      serial: ready[0].serial,
      note: `${ready.length} devices attached (${ready.map((d) => d.serial).join(", ")}); using ${ready[0].serial}. Set ANDROID_SERIAL to choose.`,
    };
  }
  return { serial: ready[0].serial };
}

/** Every entry in `adb devices`, whatever its state (device, unauthorized, offline). */
function listAllDevices() {
  let listing;
  try {
    listing = execSync("adb devices", { encoding: "utf-8", timeout: 10_000 });
  } catch (err) {
    throw new Error(`adb devices failed: ${err.message}`);
  }
  return parseAdbDevices(listing);
}

function parseAdbDevices(listing) {
  return listing
    .split("\n")
    .slice(1) // skip header line
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("*"))
    .map((l) => {
      const [serial, state] = l.split(/\s+/);
      return { serial, state };
    })
    .filter((d) => d.serial && d.state);
}

/**
 * A free emulator console port. An emulator on port N shows in adb as
 * emulator-N, so starting one on a chosen port gives us its serial up front.
 */
function pickEmulatorPort(attached) {
  const used = new Set(
    attached
      .map((d) => /^emulator-(\d+)$/.exec(d.serial))
      .filter(Boolean)
      .map((m) => Number(m[1])),
  );
  for (let port = 5554; port <= 5682; port += 2) {
    if (!used.has(port)) return port;
  }
  return null;
}

function findEmulatorBinary() {
  const sdk = resolveAndroidSdk();
  if (!sdk) return null;
  const name = process.platform === "win32" ? "emulator.exe" : "emulator";
  const bin = path.join(sdk, "emulator", name);
  return fs.existsSync(bin) ? bin : null;
}

function pickAvd(emulatorBin) {
  const out = execSync(`"${emulatorBin}" -list-avds`, { encoding: "utf-8", timeout: 10_000 });
  const avds = out.split("\n").map((l) => l.trim()).filter(Boolean);
  if (avds.length === 0) return null;
  const preferred = process.env.ANDROID_AVD;
  if (preferred && avds.includes(preferred)) return preferred;
  if (avds.includes("Pixel_9")) return "Pixel_9";
  return avds[0];
}

/** Boot an emulator and wait for it. Returns its serial, or null. */
function bootEmulator(attached) {
  const emulatorBin = findEmulatorBinary();
  if (!emulatorBin) {
    console.log("   ⚠️  Android SDK emulator binary not found (checked ANDROID_HOME, ANDROID_SDK_ROOT, ~/Library/Android/sdk).");
    return null;
  }
  const avd = pickAvd(emulatorBin);
  if (!avd) {
    console.log("   ⚠️  No AVDs configured. Create one in Android Studio first.");
    return null;
  }
  const port = pickEmulatorPort(attached);
  if (!port) {
    console.log("   ⚠️  No free emulator port (5554–5682).");
    return null;
  }
  const serial = `emulator-${port}`;
  console.log(`   No device ready — booting AVD ${avd} as ${serial}`);
  const { spawn } = require("child_process");
  const proc = spawn(emulatorBin, ["-avd", avd, "-port", String(port), "-no-snapshot-save"], {
    detached: true,
    stdio: "ignore",
  });
  proc.unref();

  // Wait for this emulator to register with adb. With -s, another device
  // being attached (or plugged in meanwhile) doesn't confuse the wait.
  const registered = spawnSync("adb", ["-s", serial, "wait-for-device"], {
    timeout: 180_000,
    stdio: "ignore",
  });
  if (registered.status !== 0) {
    console.log(`   ⚠️  ${serial} didn't appear in adb within 3 minutes.`);
    return null;
  }

  // Wait for boot completion (sys.boot_completed=1). Polls up to ~3 minutes.
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const res = spawnSync("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"], {
      encoding: "utf-8",
      timeout: 5_000,
    });
    if (res.status === 0 && (res.stdout || "").trim() === "1") {
      console.log(`   Emulator ${avd} ready.`);
      return serial;
    }
    sleepSync(2_000);
  }
  console.log(`   ⚠️  ${serial} started but sys.boot_completed never became 1.`);
  return null;
}

/** Block for ms without a shell (`sleep` doesn't exist on Windows). */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function adb(device, ...args) {
  const result = spawnSync("adb", ["-s", device, ...args], { encoding: "utf-8", timeout: 120_000 });
  if (result.status !== 0) {
    const out = [result.stdout, result.stderr].filter(Boolean).join("\n");
    throw new Error(`adb ${args.join(" ")} failed:\n${out}`);
  }
  return result.stdout || "";
}

function adbShell(device, shellCmd) {
  return adb(device, "shell", shellCmd);
}

function runInstrumentation(device, applicationId, namespace) {
  // The test class FQN uses the namespace (that's the package declaration in the
  // generated Kotlin source). The instrumentation target uses the applicationId
  // (that's the installed test APK's package, which is `<applicationId>.test`).
  const testClass = namespace || applicationId;
  const result = spawnSync(
    "adb",
    [
      "-s", device,
      "shell", "am", "instrument", "-w",
      "-e", "class", `${testClass}.QuiverCapture`,
      `${applicationId}.test/androidx.test.runner.AndroidJUnitRunner`,
    ],
    { encoding: "utf-8", timeout: 1_200_000 },
  );
  if (result.status !== 0) {
    const out = [result.stdout, result.stderr].filter(Boolean).join("\n");
    throw new Error(`am instrument failed:\n${out.slice(-3000)}`);
  }
  // `am instrument` returns 0 even on test failure; scan output for FAILURES!!!
  const stdout = result.stdout || "";
  if (/FAILURES!!!|Process crashed/.test(stdout)) {
    console.warn("   ⚠️  Some tests failed — partial captures expected");
  }
  return result;
}

// The exception line after the first "Error in testX(...):" or "Failure in"
// in am instrument output, such as "java.lang.IllegalStateException: ...".
function firstInstrumentationError(stdout) {
  const lines = stdout.split("\n");
  const i = lines.findIndex((l) => /^\s*(Error|Failure) in \w+\(/.test(l));
  if (i < 0) return null;
  const next = lines.slice(i + 1).find((l) => l.trim());
  return next ? next.trim().slice(0, 300) : null;
}

// ---------------------------------------------------------------------------
// Animations
// ---------------------------------------------------------------------------

const ANIM_KEYS = ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"];

function disableAnimations(device) {
  const originals = {};
  for (const key of ANIM_KEYS) {
    try {
      originals[key] = adbShell(device, `settings get global ${key}`).trim() || "1";
      adbShell(device, `settings put global ${key} 0`);
    } catch {
      // Not all devices support settings put — ignore.
    }
  }
  return originals;
}

function restoreAnimations(device, originals) {
  for (const [key, val] of Object.entries(originals)) {
    try { adbShell(device, `settings put global ${key} ${val}`); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Java / gradle env
// ---------------------------------------------------------------------------

function envWithJavaHome() {
  const env = { ...process.env };
  const javaHome = resolveJavaHome();
  if (javaHome) {
    env.JAVA_HOME = javaHome;
    env.PATH = `${javaHome}/bin:${process.env.PATH || ""}`;
  }
  const sdk = resolveAndroidSdk();
  if (sdk) {
    env.ANDROID_HOME = sdk;
    env.ANDROID_SDK_ROOT = sdk;
  }
  return env;
}

function resolveJavaHome() {
  if (process.env.JAVA_HOME) return process.env.JAVA_HOME;
  // Try Android Studio's bundled JDK on macOS
  const candidates = [
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
    "/Applications/Android Studio.app/Contents/jre/Contents/Home",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function resolveAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(require("os").homedir(), "Library/Android/sdk"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "platform-tools"))) return c;
  }
  return null;
}

// ---------------------------------------------------------------------------
// File injection: TestHooks.kt + AppNavigation.kt hook line
// ---------------------------------------------------------------------------

function injectFiles(appModule, metadata, testContent) {
  const injections = [];
  const pkgPath = metadata.packageName.replace(/\./g, "/");
  const mainJavaRoot = path.join(appModule.dir, "src/main/java", pkgPath);
  const testJavaRoot = path.join(appModule.dir, "src/androidTest/java", pkgPath);

  // 1. TestHooks.kt
  const testHooksPath = path.join(mainJavaRoot, "navigation/TestHooks.kt");
  if (!fs.existsSync(testHooksPath)) {
    fs.mkdirSync(path.dirname(testHooksPath), { recursive: true });
    fs.writeFileSync(testHooksPath, testHooksSource(metadata.packageName), "utf-8");
    injections.push({ type: "create", path: testHooksPath });
    console.log(`   Injected TestHooks.kt`);
  }

  // 2. AppNavigation.kt hook line (find any .kt file declaring `val navController = rememberNavController()`)
  const navHostFile = findNavHostFile(mainJavaRoot);
  if (!navHostFile) {
    throw new Error(
      `Could not find a file containing 'rememberNavController()' in ${mainJavaRoot}. ` +
        "The tool needs this to inject the TestHooks hook line.",
    );
  }
  const navHostOriginal = fs.readFileSync(navHostFile, "utf-8");
  if (!navHostOriginal.includes("TestHooks.navController = navController")) {
    const modified = injectNavHook(navHostOriginal, metadata.packageName);
    fs.writeFileSync(navHostFile, modified, "utf-8");
    injections.push({ type: "modify", path: navHostFile, original: navHostOriginal });
    console.log(`   Injected TestHooks hook into ${path.relative(appModule.dir, navHostFile)}`);
  }

  // 3. Instrumented-test dependencies the generated test needs, if the app
  // module doesn't declare them (restored with everything else).
  const buildFile = ["build.gradle.kts", "build.gradle"]
    .map((f) => path.join(appModule.dir, f))
    .find((f) => fs.existsSync(f));
  if (buildFile) {
    const buildOriginal = fs.readFileSync(buildFile, "utf-8");
    const added = addTestDependencies(buildOriginal);
    if (added) {
      fs.writeFileSync(buildFile, added.content, "utf-8");
      injections.push({ type: "modify", path: buildFile, original: buildOriginal });
      console.log(`   Added test dependencies for this run: ${added.names.join(", ")}`);
    }
  }

  // 4. QuiverCapture.kt (always overwrite, always delete afterwards)
  const flowMapCapturePath = path.join(testJavaRoot, "QuiverCapture.kt");
  if (fs.existsSync(flowMapCapturePath)) {
    const backup = fs.readFileSync(flowMapCapturePath, "utf-8");
    injections.push({ type: "modify", path: flowMapCapturePath, original: backup });
  } else {
    fs.mkdirSync(path.dirname(flowMapCapturePath), { recursive: true });
    injections.push({ type: "create", path: flowMapCapturePath });
  }
  fs.writeFileSync(flowMapCapturePath, testContent, "utf-8");

  return injections;
}

// Instrumented-test libraries QuiverCapture.kt uses: what to add, and how to
// tell one is already there (in an androidTestImplementation line, by
// coordinate or by version-catalog alias).
const TEST_DEPENDENCIES = [
  { name: "Compose ui-test-junit4", present: /ui[.-]test[.-]junit4/, line: '"androidx.compose.ui:ui-test-junit4"', needsBom: true },
  { name: "androidx.test.ext:junit", present: /androidx[.-]test[.-]ext|androidx[.-]junit\b|ext[.-]junit/, line: '"androidx.test.ext:junit:1.3.0"' },
  { name: "androidx.test:runner", present: /androidx[.-]test[.:-]runner|test[.-]runner\b|espresso/, line: '"androidx.test:runner:1.7.0"' },
  // Compose's ui-test pulls in an older Espresso that calls
  // InputManager.getInstance, which Android 16 (API 36) removed, so every
  // test fails. Espresso 3.7 and AndroidX Test 1.7 fixed that.
  { name: "Espresso 3.7", present: /espresso/, line: '"androidx.test.espresso:espresso-core:3.7.0"' },
  { name: "junit", present: /\bjunit[:"']|libs\.junit\b|androidx[.-]junit\b|ext[.-]junit/, line: '"junit:junit:4.13.2"' },
];

/**
 * Add the instrumented-test dependencies QuiverCapture.kt needs to an app
 * module's build file (Kotlin or Groovy DSL; the same call syntax works in
 * both). Only the missing ones are added, at the end of the top-level
 * dependencies { } block. ui-test-junit4 has no version of its own, so it's
 * added with the module's Compose BOM; without a BOM it's left out and the
 * build will say so.
 *
 * Returns { content, names } or null when nothing is missing.
 */
function addTestDependencies(content) {
  const androidTestLines = content
    .split("\n")
    .filter((l) => /^\s*androidTestImplementation\b/.test(l))
    .join("\n");
  const missing = TEST_DEPENDENCIES.filter((d) => !d.present.test(androidTestLines));
  if (missing.length === 0) return null;

  const block = /^dependencies\s*\{/m.exec(content);
  if (!block) return null;
  const close = matchingBrace(content, block.index + block[0].length - 1);
  if (close < 0) return null;

  const bom = /platform\(\s*[^()]*compose[.-]bom[^()]*\)/.exec(content);
  const lines = [];
  const names = [];
  if (missing.some((d) => d.needsBom) && bom && !/androidTestImplementation\s*\(\s*(platform\(|composeBom)/.test(androidTestLines)) {
    lines.push(`androidTestImplementation(${bom[0]})`);
  }
  for (const d of missing) {
    if (d.needsBom && !bom) continue;
    lines.push(`androidTestImplementation(${d.line})`);
    names.push(d.name);
  }
  if (names.length === 0) return null;

  const insert = `\n    // [quiver-injected] instrumented-test dependencies for QuiverCapture.kt\n${lines.map((l) => `    ${l}`).join("\n")}\n`;
  return { content: content.slice(0, close) + insert + content.slice(close), names };
}

// Index of the } matching the { at open, skipping strings and comments.
function matchingBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { const nl = text.indexOf("\n", i); if (nl < 0) return -1; i = nl; continue; }
    if (c === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); if (e < 0) return -1; i = e + 1; continue; }
    if (c === '"' || c === "'") { const q = c; i++; while (i < text.length && text[i] !== q) { if (text[i] === "\\") i++; i++; } continue; }
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function testHooksSource(packageName) {
  return `package ${packageName}.navigation

// Auto-generated by quiver. Removed automatically after the run.

import androidx.annotation.VisibleForTesting
import androidx.navigation.NavHostController

@VisibleForTesting
object TestHooks {
    var navController: NavHostController? = null
}
`;
}

function findNavHostFile(mainJavaRoot) {
  const ktFiles = globSync("**/*.kt", { cwd: mainJavaRoot, absolute: true });
  for (const f of ktFiles) {
    const content = fs.readFileSync(f, "utf-8");
    if (content.includes("rememberNavController()") && content.includes("NavHost")) {
      return f;
    }
  }
  return null;
}

/**
 * Insert:
 *   import <pkg>.navigation.TestHooks
 *   import androidx.compose.runtime.LaunchedEffect (if not present)
 *   LaunchedEffect(navController) { TestHooks.navController = navController }
 *
 * Anchor for the hook line: the line containing `rememberNavController()`.
 * Import anchor: after the last existing `import` line.
 */
function injectNavHook(source, packageName) {
  let out = source;

  // Ensure imports are present
  const importsNeeded = [
    `import ${packageName}.navigation.TestHooks`,
    `import androidx.compose.runtime.LaunchedEffect`,
  ];
  const missingImports = importsNeeded.filter((imp) => !out.includes(imp));
  if (missingImports.length > 0) {
    // Insert after the last import line
    const importLineRe = /^import\s.+$/gm;
    let lastImportEnd = -1;
    let m;
    while ((m = importLineRe.exec(out)) !== null) {
      lastImportEnd = m.index + m[0].length;
    }
    if (lastImportEnd === -1) {
      throw new Error("Could not find any existing 'import' line to anchor inserts on");
    }
    const insertion = "\n" + missingImports.join("\n");
    out = out.slice(0, lastImportEnd) + insertion + out.slice(lastImportEnd);
  }

  // Insert the LaunchedEffect immediately after `val navController = rememberNavController()`
  const anchorRe = /(val\s+navController\s*=\s*rememberNavController\([^)]*\)\s*)/;
  const match = out.match(anchorRe);
  if (!match) {
    throw new Error(
      "Could not find `val navController = rememberNavController()` anchor. " +
        "Update injectNavHook to handle this file's naming.",
    );
  }
  const insertPoint = match.index + match[0].length;
  const leadingWs = detectIndent(out, match.index);
  const hookLine = `\n${leadingWs}LaunchedEffect(navController) { TestHooks.navController = navController }\n`;
  out = out.slice(0, insertPoint) + hookLine + out.slice(insertPoint);

  return out;
}

function detectIndent(source, anchorIdx) {
  // Walk back to start of line
  let i = anchorIdx;
  while (i > 0 && source[i - 1] !== "\n") i--;
  let j = i;
  while (j < source.length && (source[j] === " " || source[j] === "\t")) j++;
  return source.slice(i, j);
}

module.exports = {
  crawlAndScreenshotAndroid,
  buildCopyFor,
  addTestDependencies,
  firstInstrumentationError,
  // Device/build helpers reused by the native recorder (src/android-recorder.js).
  findAppModule,
  extractProjectMetadata,
  findDevice,
  chooseDevice,
  parseAdbDevices,
  pickEmulatorPort,
  listAllDevices,
  bootEmulator,
  getGradlewName,
  findApk,
  adb,
  adbShell,
  envWithJavaHome,
  findNavHostFile,
  detectIndent,
  disableAnimations,
  restoreAnimations,
};
