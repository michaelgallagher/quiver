const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createTimer, timingsFor, addTimingsToMeta } = require("../src/phase-timer");

test("timings: each phase's name and time, and the total", () => {
  const timer = createTimer();
  timer.start("Parse");
  timer.start("Screenshots: build");
  timer.stop();
  const t = timingsFor(timer);
  assert.deepEqual(t.phases.map((p) => p.name), ["Parse", "Screenshots: build"]);
  assert.ok(t.phases.every((p) => Number.isInteger(p.ms) && p.ms >= 0));
  assert.ok(t.totalMs >= t.phases.reduce((a, p) => a + p.ms, 0));
});

test("timings are added to each meta.json, keeping what's there; a missing file is skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-timer-"));
  try {
    const file = path.join(dir, "meta.json");
    fs.writeFileSync(file, JSON.stringify({ name: "map", nodeCount: 3 }));
    const timer = createTimer();
    timer.start("Parse");
    timer.stop();
    addTimingsToMeta([file, file, path.join(dir, "missing", "meta.json")], timer);
    const meta = JSON.parse(fs.readFileSync(file, "utf-8"));
    assert.equal(meta.nodeCount, 3);
    assert.deepEqual(meta.timings.phases.map((p) => p.name), ["Parse"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
