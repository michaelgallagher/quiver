const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { openScreenCache, hashProject, screenKey, lookup, store } = require("../src/screen-cache");
const { routeFilesFor } = require("../src/swift-spike-runner");
const { generateAndroidTest } = require("../src/android-test-generator");

function tmp() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "quiver-screen-cache-")));
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

// A small SwiftUI-like project: Home uses a card that's another screen's file,
// Profile is on its own, and there's a shared model.
function project() {
  const dir = tmp();
  write(dir, "App/HomeView.swift", "struct HomeView: View { var body: some View { MessagesView() } }");
  write(dir, "App/MessagesView.swift", "struct MessagesView: View { }");
  write(dir, "App/ProfileView.swift", "struct ProfileView: View { }");
  write(dir, "App/Models.swift", "struct Patient { }");
  write(dir, "README.md", "notes");
  return dir;
}
const SCREENS = ["App/HomeView.swift", "App/MessagesView.swift", "App/ProfileView.swift"];
const keys = (dir, extra) => {
  const p = hashProject(dir, SCREENS, extra);
  return Object.fromEntries(SCREENS.map((f) => [path.basename(f, ".swift"), screenKey(p, [f], { route: f })]));
};

test("a screen's key changes with its own file and the screens it uses, not others", () => {
  const dir = project();
  const before = keys(dir);
  assert.deepEqual(keys(dir), before, "stable");

  write(dir, "App/MessagesView.swift", "struct MessagesView: View { let unread = 2 }");
  const after = keys(dir);
  assert.notEqual(after.MessagesView, before.MessagesView);
  assert.notEqual(after.HomeView, before.HomeView, "Home uses MessagesView");
  assert.equal(after.ProfileView, before.ProfileView);
});

test("any other project file changes every key; notes and Quiver's output don't", () => {
  const dir = project();
  const before = keys(dir, { extraIgnore: ["out/**"] });
  write(dir, "README.md", "more notes");
  write(dir, "out/maps/ios/screenshots/HomeView.png", "png");
  write(dir, "scenarios/demo.flow", "flow");
  assert.deepEqual(keys(dir, { extraIgnore: ["out/**"] }), before);

  write(dir, "App/Models.swift", "struct Patient { let name: String }");
  const after = keys(dir, { extraIgnore: ["out/**"] });
  for (const k of Object.keys(before)) assert.notEqual(after[k], before[k], k);
});

test("the key covers the route's other files, the device, the route and Quiver's version", () => {
  const dir = project();
  const p = hashProject(dir, SCREENS);
  const base = screenKey(p, ["App/ProfileView.swift"], { device: { model: "iPhone 17 Pro" }, route: "profile", harness: "a" });
  assert.notEqual(screenKey(p, ["App/ProfileView.swift", "App/HomeView.swift"], { device: { model: "iPhone 17 Pro" }, route: "profile", harness: "a" }), base);
  assert.notEqual(screenKey(p, ["App/ProfileView.swift"], { device: { model: "iPhone 17 Pro", appearance: "dark" }, route: "profile", harness: "a" }), base);
  assert.notEqual(screenKey(p, ["App/ProfileView.swift"], { device: { model: "iPhone 17 Pro" }, route: "profile/x", harness: "a" }), base);
  assert.notEqual(screenKey(p, ["App/ProfileView.swift"], { device: { model: "iPhone 17 Pro" }, route: "profile", harness: "b" }), base);
});

test("stored screenshots are found until they expire", () => {
  const cacheDir = tmp();
  const png = path.join(tmp(), "shot.png");
  fs.writeFileSync(png, "png bytes");
  assert.equal(lookup("k1", { cacheDir }), null);
  store("k1", png, { cacheDir });
  const hit = lookup("k1", { cacheDir });
  assert.equal(fs.readFileSync(hit, "utf-8"), "png bytes");
  assert.equal(lookup("k1", { cacheDir, ttlMs: 1000, now: Date.now() + 5000 }), null, "expired");
});

test("openScreenCache counts hits and misses, and is off when asked", () => {
  const dir = project();
  const cacheDir = tmp();
  const png = path.join(tmp(), "shot.png");
  fs.writeFileSync(png, "png");
  const open = () => openScreenCache({ platform: "ios", prototypePath: dir, screenFiles: SCREENS, device: { model: "x" }, cacheDir });
  const first = open();
  const key = first.keyFor(["App/HomeView.swift"], "home");
  assert.equal(first.lookup(key), null);
  first.store(key, png);
  const second = open();
  assert.equal(second.keyFor(["App/HomeView.swift"], "home"), key);
  assert.ok(second.lookup(key));
  assert.deepEqual([first.stats, second.stats], [{ hits: 0, misses: 1 }, { hits: 1, misses: 0 }]);

  assert.equal(openScreenCache({ enabled: false, platform: "ios", prototypePath: dir, screenFiles: SCREENS }), null);
  process.env.QUIVER_NO_SCREEN_CACHE = "1";
  try {
    assert.equal(open(), null);
  } finally {
    delete process.env.QUIVER_NO_SCREEN_CACHE;
  }
});

test("iOS: a route's files are its screen's and those of the screens above it", () => {
  const graph = { nodes: [
    { id: "ProfileView", filePath: "App/ProfileView.swift" },
    { id: "SwitcherView", filePath: "App/SwitcherView.swift" },
    { id: "AddView", filePath: "App/AddView.swift" },
  ] };
  const routePlan = { allRoutes: [
    { route: "profile", nodeId: "ProfileView" },
    { route: "profile/SwitcherView", nodeId: "SwitcherView" },
    { route: "profile/SwitcherView/AddView", nodeId: "AddView" },
  ], sheetRoutes: [] };
  const files = routeFilesFor(graph, routePlan);
  assert.deepEqual(files({ nodeId: "AddView", route: "profile/SwitcherView/AddView" }),
    ["App/AddView.swift", "App/ProfileView.swift", "App/SwitcherView.swift"]);
  assert.deepEqual(files({ nodeId: "ProfileView", route: "profile" }), ["App/ProfileView.swift"]);
});

test("Android: the generated test can be limited to the screens not in the cache", () => {
  const graph = { nodes: [
    { id: "home", type: "screen", rawRoute: "home" },
    { id: "messages", type: "screen", rawRoute: "messages" },
  ] };
  const all = generateAndroidTest(graph, "com.example", "MainActivity");
  const some = generateAndroidTest(graph, "com.example", "MainActivity", {}, { only: new Set(["messages"]) });
  assert.equal((all.match(/@Test/g) || []).length, 2);
  assert.equal((some.match(/@Test/g) || []).length, 1);
  assert.match(some, /"messages"/);
  assert.equal(generateAndroidTest(graph, "com.example", "MainActivity", {}, { only: new Set() }), null);
});
