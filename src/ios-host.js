/**
 * Host-side helpers for building and running an iOS prototype: Xcode,
 * xcodebuild and the Simulator. Shared by the iOS capture paths
 * (src/swift-spike-runner.js, src/swift-crawler.js) and the iOS recorder
 * (src/ios-recorder.js).
 */

const { execSync, spawnSync } = require("child_process");
const { globSync } = require("glob");
const path = require("path");
const fs = require("fs");

/**
 * Find the Xcode developer directory.
 * Prefers a full Xcode.app install over Command Line Tools.
 */
function findDeveloperDir() {
  const xcodePath = "/Applications/Xcode.app/Contents/Developer";
  if (fs.existsSync(xcodePath)) return xcodePath;

  try {
    const selected = execSync("xcode-select -p", {
      encoding: "utf-8",
    }).trim();
    if (selected && fs.existsSync(selected)) return selected;
  } catch {
    // ignore
  }

  throw new Error(
    "Xcode not found. Install Xcode from the Mac App Store and try again.",
  );
}

/**
 * Locate the .xcworkspace or .xcodeproj in the project root.
 * Prefers .xcworkspace (used by CocoaPods / Swift Package Manager).
 */
function findXcodeProject(prototypePath) {
  const workspaces = globSync("*.xcworkspace", {
    cwd: prototypePath,
    absolute: true,
  }).filter((w) => !w.includes(".xcodeproj/"));

  if (workspaces.length > 0) return workspaces[0];

  // Skip .xcodeproj folders with no project file (left-over Xcode user state).
  const projects = globSync("*.xcodeproj", {
    cwd: prototypePath,
    absolute: true,
  })
    .sort()
    .filter((p) => fs.existsSync(path.join(p, "project.pbxproj")) || fs.existsSync(path.join(p, "project.xcproj")));

  if (projects.length > 0) return projects[0];

  throw new Error(
    `No Xcode project found in ${prototypePath}. Make sure you're pointing at the project root.`,
  );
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

function run(cmd, args) {
  const result = spawnSync(cmd, args, { encoding: "utf-8", timeout: 60_000 });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

module.exports = {
  findDeveloperDir,
  findXcodeProject,
  getScheme,
  findOrBootSimulator,
  findBuiltApp,
  extractBundleId,
  formatBuildError,
  run,
};
