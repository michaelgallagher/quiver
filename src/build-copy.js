/**
 * A kept copy of a native prototype to inject into and build from (Phase 5.3).
 *
 * The native capture paths and recorders used to inject hooks into the
 * prototype itself and restore the files afterwards. A crash or Ctrl-C at the
 * wrong moment could leave injected code in the user's working tree. Now each
 * run syncs the prototype into a copy, injects there and builds there:
 *
 *   ~/.cache/quiver/build/<folder name>-<hash of its path>/
 *
 * (under $XDG_CACHE_HOME when it's set). The copy is kept between runs, with
 * its build output, so builds stay incremental. The sync uses rsync with
 * --delete, so files deleted from the prototype go from the copy too, and it
 * keeps modification times, so Xcode and Gradle only rebuild what changed.
 * Build output and other generated folders are excluded from the sync, which
 * also protects the copy's own from --delete.
 *
 * Quiver builds in place instead, as before, when:
 *  - the project refers to files outside its folder (a relative Swift package,
 *    a Gradle includeBuild, a project file reference starting "../"), which
 *    wouldn't resolve from the copy;
 *  - rsync isn't available or the sync fails;
 *  - QUIVER_BUILD_IN_PLACE=1 is set.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { globSync } = require("glob");

// Not copied: build output, caches, version control and editor state. The
// copy's own versions of these are left alone by --delete.
const EXCLUDE = [
  ".git/",
  "build/",
  ".gradle/",
  ".kotlin/",
  ".idea/",
  ".cxx/",
  ".externalNativeBuild/",
  "DerivedData/",
  ".build/",
  ".swiftpm/",
  "xcuserdata/",
  "node_modules/",
  ".DS_Store",
];

function getBuildCopyRoot() {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), ".cache");
  return path.join(base, "quiver", "build");
}

/** Where the copy of this prototype lives. */
function buildCopyDir(prototypePath, root = getBuildCopyRoot()) {
  const real = fs.realpathSync(prototypePath);
  const hash = crypto.createHash("sha1").update(real).digest("hex").slice(0, 10);
  const name = path.basename(real).replace(/[^a-zA-Z0-9_-]/g, "-");
  return path.join(root, `${name}-${hash}`);
}

/**
 * References from the project to files outside its folder, which a copy
 * elsewhere can't follow. Returns a short description of the first, or null.
 */
function outsideReference(prototypePath) {
  const ignore = ["**/node_modules/**", "**/build/**", "**/.build/**", "**/DerivedData/**"];
  const checks = [
    // Xcode: file, group and package references ("path = ../Shared;",
    // relativePath = "../Kit"), and workspace locations ("group:../X").
    { glob: "**/*.xcodeproj/project.pbxproj", re: /\b(?:path|relativePath)\s*=\s*"?\.\.\//m },
    { glob: "**/*.xcworkspace/contents.xcworkspacedata", re: /location\s*=\s*"(?:group|container):\.\.\//m },
    { glob: "**/Package.swift", re: /\.package\s*\(\s*(?:name:\s*"[^"]*",\s*)?path:\s*"\.\.\//m },
    // Gradle: included builds and projects outside the root.
    { glob: "**/settings.gradle{,.kts}", re: /(?:includeBuild\s*\(?\s*["']\.\.\/|projectDir\s*=\s*(?:file\s*\(\s*)?["']\.\.\/|File\s*\(\s*(?:rootDir|settingsDir)\s*,\s*["']\.\.\/)/m },
  ];
  for (const { glob, re } of checks) {
    for (const file of globSync(glob, { cwd: prototypePath, absolute: true, ignore, dot: true })) {
      let text;
      try { text = fs.readFileSync(file, "utf-8"); } catch { continue; }
      const m = text.match(re);
      if (m) return `${path.relative(prototypePath, file)} refers to "${m[0].trim()}"`;
    }
  }
  return null;
}

/**
 * Sync the prototype into its build copy and return where to work:
 *   { dir, inPlace, reason?, toOriginal(text) }
 * dir is the copy, or prototypePath itself when building in place (reason
 * says why). toOriginal rewrites copy paths in text, such as build errors,
 * back to the prototype's.
 */
function prepareBuildCopy(prototypePath, { root, log = console.log, inPlaceReason } = {}) {
  const inPlace = (reason) => {
    if (reason) log(`   Building in the prototype's own folder: ${reason}`);
    return { dir: prototypePath, inPlace: true, reason, toOriginal: (t) => t, rebase: (p) => p };
  };
  if (process.env.QUIVER_BUILD_IN_PLACE === "1") return inPlace("QUIVER_BUILD_IN_PLACE is set");
  if (inPlaceReason) return inPlace(inPlaceReason);
  const outside = outsideReference(prototypePath);
  if (outside) return inPlace(`${outside}, which a copy can't follow`);

  const dir = buildCopyDir(prototypePath, root);
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.now();
  const result = spawnSync(
    "rsync",
    ["-a", "--delete", ...EXCLUDE.flatMap((e) => ["--exclude", e]), `${prototypePath.replace(/\/+$/, "")}/`, `${dir}/`],
    { encoding: "utf-8" },
  );
  if (result.error || result.status !== 0) {
    const why = result.error ? result.error.message : (result.stderr || "").trim().split("\n").pop();
    return inPlace(`copying it failed (${why})`);
  }
  log(`   Building from a copy (${((Date.now() - t0) / 1000).toFixed(1)}s to sync): ${dir}`);
  const real = fs.realpathSync(prototypePath);
  return {
    dir,
    inPlace: false,
    toOriginal: (text) => String(text).split(dir).join(real),
    // The same file or folder in the copy.
    rebase: (p) => rebasePath(p, prototypePath, dir),
  };
}

/** p, if it's inside fromDir, as the same path inside toDir. */
function rebasePath(p, fromDir, toDir) {
  if (typeof p !== "string" || fromDir === toDir) return p;
  for (const base of new Set([fs.realpathSync(fromDir), path.resolve(fromDir)])) {
    if (p === base || p.startsWith(base + path.sep)) return path.join(toDir, p.slice(base.length));
  }
  return p;
}

/** Whether p is fromDir or inside it. */
function isInside(p, dir) {
  const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Point parsed views' file paths at the same files in the copy, so injection
 * edits the copy. Returns new objects; the originals are left alone.
 */
function rebaseParsedViews(parsedViews, fromDir, toDir) {
  if (!parsedViews || fromDir === toDir) return parsedViews;
  const rebase = (p) => rebasePath(p, fromDir, toDir);
  const one = (v) => (v && typeof v === "object" && "filePath" in v ? { ...v, filePath: rebase(v.filePath) } : v);
  if (parsedViews instanceof Map) return new Map([...parsedViews].map(([k, v]) => [k, one(v)]));
  if (Array.isArray(parsedViews)) return parsedViews.map(one);
  return Object.fromEntries(Object.entries(parsedViews).map(([k, v]) => [k, one(v)]));
}

module.exports = {
  prepareBuildCopy,
  buildCopyDir,
  outsideReference,
  rebaseParsedViews,
  rebasePath,
  isInside,
  getBuildCopyRoot,
  EXCLUDE,
};
