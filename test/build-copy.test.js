const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  prepareBuildCopy,
  buildCopyDir,
  outsideReference,
  rebaseParsedViews,
  isInside,
} = require("../src/build-copy");

function tmp() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "quiver-build-copy-")));
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
const quiet = { log: () => {} };

test("the copy has the sources but not build output or .git, and the prototype is untouched", () => {
  const proto = tmp();
  const root = tmp();
  write(proto, "App/HomeView.swift", "struct HomeView {}");
  write(proto, "app/build/out.apk", "apk");
  write(proto, ".git/HEAD", "ref");
  write(proto, "App.xcodeproj/xcuserdata/me.xcuserdatad/x", "x");

  const work = prepareBuildCopy(proto, { root, ...quiet });
  assert.equal(work.inPlace, false);
  assert.equal(work.dir, buildCopyDir(proto, root));
  assert.ok(work.dir.startsWith(root));
  assert.equal(fs.readFileSync(path.join(work.dir, "App/HomeView.swift"), "utf-8"), "struct HomeView {}");
  for (const skipped of ["app/build", ".git", "App.xcodeproj/xcuserdata"]) {
    assert.ok(!fs.existsSync(path.join(work.dir, skipped)), `${skipped} isn't copied`);
  }

  // Injecting into the copy leaves the prototype alone.
  fs.writeFileSync(work.rebase(path.join(proto, "App/HomeView.swift")), "// injected");
  assert.equal(fs.readFileSync(path.join(proto, "App/HomeView.swift"), "utf-8"), "struct HomeView {}");
});

test("a second sync restores injected files, drops deleted ones and keeps the copy's build output", () => {
  const proto = tmp();
  const root = tmp();
  write(proto, "a.swift", "a");
  write(proto, "gone.swift", "gone");
  const first = prepareBuildCopy(proto, { root, ...quiet });
  fs.writeFileSync(path.join(first.dir, "a.swift"), "a // injected");
  write(first.dir, "build/cache.bin", "kept");
  write(first.dir, ".gradle/state", "kept");
  fs.rmSync(path.join(proto, "gone.swift"));

  const second = prepareBuildCopy(proto, { root, ...quiet });
  assert.equal(second.dir, first.dir);
  assert.equal(fs.readFileSync(path.join(second.dir, "a.swift"), "utf-8"), "a");
  assert.ok(!fs.existsSync(path.join(second.dir, "gone.swift")));
  assert.equal(fs.readFileSync(path.join(second.dir, "build/cache.bin"), "utf-8"), "kept");
  assert.equal(fs.readFileSync(path.join(second.dir, ".gradle/state"), "utf-8"), "kept");
  // Modification times are kept, so Xcode and Gradle see unchanged files as unchanged.
  assert.equal(
    Math.floor(fs.statSync(path.join(second.dir, "a.swift")).mtimeMs / 1000),
    Math.floor(fs.statSync(path.join(proto, "a.swift")).mtimeMs / 1000),
  );
});

test("references outside the folder are found", () => {
  const cases = [
    ["App.xcodeproj/project.pbxproj", 'A = {isa = XCLocalSwiftPackageReference; relativePath = ../SharedKit; };'],
    ["App.xcodeproj/project.pbxproj", "B = {isa = PBXFileReference; path = ../Shared/Theme.swift; };"],
    ["App.xcworkspace/contents.xcworkspacedata", '<FileRef location = "group:../Other/Other.xcodeproj">'],
    ["Package.swift", '.package(path: "../DesignSystem")'],
    ["settings.gradle.kts", 'includeBuild("../design-system")'],
    ["settings.gradle", "project(':ds').projectDir = file('../ds')"],
  ];
  for (const [file, text] of cases) {
    const proto = tmp();
    write(proto, file, text);
    assert.match(outsideReference(proto) || "", new RegExp(file.replace(/[.]/g, "\\.")), `${file}: ${text}`);
  }
  const fine = tmp();
  write(fine, "App.xcodeproj/project.pbxproj", 'A = {path = HomeView.swift; }; B = {relativePath = "Packages/Kit"; };');
  write(fine, "settings.gradle.kts", 'include(":app")\nincludeBuild("build-logic")');
  assert.equal(outsideReference(fine), null);
});

test("builds in place when the project refers outside its folder, or when asked to", () => {
  const proto = tmp();
  const root = tmp();
  write(proto, "settings.gradle.kts", 'includeBuild("../design-system")');
  const lines = [];
  const work = prepareBuildCopy(proto, { root, log: (l) => lines.push(l) });
  assert.equal(work.inPlace, true);
  assert.equal(work.dir, proto);
  assert.match(lines.join("\n"), /Building in the prototype's own folder: settings\.gradle\.kts refers to/);
  assert.equal(fs.readdirSync(root).length, 0, "nothing copied");

  const plain = tmp();
  write(plain, "a.swift", "a");
  process.env.QUIVER_BUILD_IN_PLACE = "1";
  try {
    assert.equal(prepareBuildCopy(plain, { root, ...quiet }).dir, plain);
  } finally {
    delete process.env.QUIVER_BUILD_IN_PLACE;
  }
  assert.equal(prepareBuildCopy(plain, { root, inPlaceReason: "gradlew is above it", ...quiet }).dir, plain);
});

test("parsed views and build errors are mapped between the prototype and the copy", () => {
  const proto = tmp();
  const root = tmp();
  write(proto, "App/HomeView.swift", "");
  const work = prepareBuildCopy(proto, { root, ...quiet });
  const views = [
    { viewName: "HomeView", filePath: path.join(proto, "App/HomeView.swift") },
    { viewName: "Elsewhere", filePath: "/somewhere/else.swift" },
    { viewName: "NoFile" },
  ];
  const rebased = rebaseParsedViews(views, proto, work.dir);
  assert.equal(rebased[0].filePath, path.join(work.dir, "App/HomeView.swift"));
  assert.equal(rebased[1].filePath, "/somewhere/else.swift");
  assert.deepEqual(rebased[2], { viewName: "NoFile" });
  assert.equal(views[0].filePath, path.join(proto, "App/HomeView.swift"), "originals untouched");

  const error = `${work.dir}/App/HomeView.swift:3:1: error: expected '}'`;
  assert.equal(work.toOriginal(error), `${proto}/App/HomeView.swift:3:1: error: expected '}'`);

  assert.ok(isInside(path.join(proto, "App"), proto));
  assert.ok(!isInside(path.dirname(proto), proto));
});
