/**
 * Per-screen cache of native screenshots (Phase 5.4).
 *
 * A screenshot is reused when nothing that could change how the screen looks
 * has changed. The key covers:
 *
 *  - the screen's own source file;
 *  - the source files of the screens it uses (it mentions a type or function
 *    one of them declares, followed by "(") and of the screens on its route;
 *  - every other file in the project, as one hash ("shared"): models, sample
 *    data, components, assets, the project and build files. Editing any of
 *    them invalidates every screen, because Quiver can't tell which screens
 *    use them;
 *  - Quiver's own capture code for the platform, so a new Quiver version
 *    captures afresh;
 *  - the device: model, OS version, screen size and appearance settings;
 *  - the route, including any override from the config.
 *
 * Only captured screens are stored. Entries expire after ttlMs (24 hours by
 * default, like the web jump-off cache), because prototypes often show dates
 * worked out from today.
 *
 * Location: $XDG_CACHE_HOME/quiver/native-screens/, else ~/.cache/quiver/...
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { globSync } = require("glob");

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

// Not part of the project hash: what the build copy skips (src/build-copy.js),
// plus Quiver's own output and files that don't reach the app.
const IGNORE = [
  "**/.git/**",
  "**/build/**",
  "**/.gradle/**",
  "**/.kotlin/**",
  "**/.idea/**",
  "**/.cxx/**",
  "**/DerivedData/**",
  "**/.build/**",
  "**/.swiftpm/**",
  "**/xcuserdata/**",
  "**/node_modules/**",
  "**/quiver-output/**",
  "**/flow-map-output/**",
  "**/scenarios/**",
  "**/*Tests/**",
  "**/src/test/**",
  "**/src/androidTest/**",
  "**/*.md",
  "**/.DS_Store",
];

// Quiver's code that decides what a native screenshot shows.
const HARNESS_FILES = {
  ios: ["swift-injector.js", "swift-spike-runner.js", "swift-crawler.js", "xctest-generator.js"],
  android: ["android-test-generator.js", "kotlin-crawler.js"],
};

function getCacheDir() {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), ".cache");
  return path.join(base, "quiver", "native-screens");
}

const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

function harnessVersion(platform) {
  const h = crypto.createHash("sha256");
  for (const f of HARNESS_FILES[platform] || []) {
    h.update(f);
    h.update(fs.readFileSync(path.join(__dirname, f)));
  }
  return h.digest("hex").slice(0, 16);
}

/**
 * Hash the project once per run. screenFiles are the screens' source files
 * (relative to prototypePath); every other file goes into the shared hash.
 * extraIgnore: more globs to leave out, such as the run's output folder when
 * it's inside the prototype.
 */
function hashProject(prototypePath, screenFiles, { extraIgnore = [] } = {}) {
  const screens = new Set(screenFiles.filter(Boolean).map((f) => path.normalize(f)));
  const files = globSync("**/*", {
    cwd: prototypePath, nodir: true, dot: true, ignore: [...IGNORE, ...extraIgnore],
  }).map((f) => path.normalize(f)).sort();
  const shared = crypto.createHash("sha256");
  const fileHashes = new Map();
  const declared = new Map(); // screen file → names it declares
  for (const rel of files) {
    let data;
    try { data = fs.readFileSync(path.join(prototypePath, rel)); } catch { continue; }
    if (screens.has(rel)) {
      fileHashes.set(rel, sha(data));
      declared.set(rel, declaredNames(data.toString("utf-8")));
    } else {
      shared.update(rel);
      shared.update("\0");
      shared.update(sha(data));
      shared.update("\0");
    }
  }
  // Which other screen files each screen file uses.
  const uses = new Map();
  for (const rel of fileHashes.keys()) {
    const text = fs.readFileSync(path.join(prototypePath, rel), "utf-8");
    const mine = declared.get(rel);
    const used = [];
    for (const [other, names] of declared) {
      if (other === rel) continue;
      if ([...names].some((n) => !mine.has(n) && new RegExp(`\\b${n}\\s*[({]`).test(text))) used.push(other);
    }
    uses.set(rel, used);
  }
  return { shared: shared.digest("hex"), fileHashes, uses };
}

/** Types and functions a Swift or Kotlin file declares. */
function declaredNames(text) {
  const names = new Set();
  for (const m of text.matchAll(/\b(?:struct|class|enum|fun|object)\s+([A-Z][A-Za-z0-9_]*)/g)) names.add(m[1]);
  return names;
}

/**
 * The cache key for one screen.
 *   project:  from hashProject
 *   files:    the screen's own file and those of the screens on its route
 *   context:  everything else (platform, harness version, device, route)
 */
function screenKey(project, files, context) {
  const all = new Set();
  const add = (f) => {
    if (!f) return;
    const rel = path.normalize(f);
    if (all.has(rel)) return;
    all.add(rel);
    for (const u of project.uses.get(rel) || []) add(u);
  };
  for (const f of files) add(f);
  const parts = [...all].sort().map((f) => `${f}=${project.fileHashes.get(f) || "missing"}`);
  return sha(stableStringify({ shared: project.shared, files: parts, ...context })).slice(0, 32);
}

/** The cached PNG's path for key, or null on a miss or an expired entry. */
function lookup(key, { cacheDir = getCacheDir(), ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  const png = path.join(cacheDir, `${key}.png`);
  try {
    const age = now - fs.statSync(png).mtimeMs;
    return age <= ttlMs ? png : null;
  } catch {
    return null;
  }
}

function store(key, pngPath, { cacheDir = getCacheDir() } = {}) {
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = path.join(cacheDir, `${key}.png.tmp-${process.pid}`);
    fs.copyFileSync(pngPath, tmp);
    fs.renameSync(tmp, path.join(cacheDir, `${key}.png`));
  } catch {
    // The cache is best-effort.
  }
}

function clearCache({ cacheDir = getCacheDir() } = {}) {
  fs.rmSync(cacheDir, { recursive: true, force: true });
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * Set up the cache for one run. Returns null when it's off. Otherwise
 * { keyFor(files, route), lookup(key), store(key, png), stats }.
 */
function openScreenCache({ enabled = true, platform, prototypePath, screenFiles, device, outputDir, cacheDir, ttlMs }) {
  if (!enabled || process.env.QUIVER_NO_SCREEN_CACHE === "1") return null;
  const extraIgnore = [];
  if (outputDir) {
    const rel = path.relative(prototypePath, outputDir);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) extraIgnore.push(`${rel}/**`);
  }
  const project = hashProject(prototypePath, screenFiles, { extraIgnore });
  const context = { platform, harness: harnessVersion(platform), device };
  const stats = { hits: 0, misses: 0 };
  return {
    stats,
    keyFor: (files, route) => screenKey(project, files, { ...context, route }),
    lookup: (key) => {
      const hit = lookup(key, { cacheDir, ttlMs });
      stats[hit ? "hits" : "misses"]++;
      return hit;
    },
    store: (key, png) => store(key, png, { cacheDir }),
  };
}

module.exports = {
  openScreenCache,
  hashProject,
  screenKey,
  harnessVersion,
  declaredNames,
  lookup,
  store,
  clearCache,
  getCacheDir,
  DEFAULT_TTL_MS,
};
