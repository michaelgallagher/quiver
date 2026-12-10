const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { parseFlowText } = require("../src/flow-parser");
const { serializeFlow, deriveScope } = require("../src/flow-serializer");
const { matchGolden } = require("./helpers/golden");

const EXAMPLES = path.join(__dirname, "..", "docs", "example-scenarios");

test("example .flow files parse to the recorded structure", () => {
  const files = fs.readdirSync(EXAMPLES).filter((f) => f.endsWith(".flow")).sort();
  assert.ok(files.length > 0);
  const parsed = {};
  for (const f of files) {
    parsed[f] = parseFlowText(fs.readFileSync(path.join(EXAMPLES, f), "utf-8"), f);
  }
  matchGolden("flow-examples", parsed);
});

test("serialized recordings parse back to the same steps", () => {
  const setupSteps = [
    { type: "goto", url: "/login" },
    { type: "fill", selector: "#email", value: 'quote"inside' },
    { type: "click", selector: "button[type=submit]" },
  ];
  const mapSteps = [
    { type: "visit", url: "/home" },
    { type: "click", selector: "a:has-text('Next')" },
    { type: "snapshot" },
    { type: "check", selector: "#c1" },
    { type: "select", selector: "#s", value: "Two" },
    { type: "visit", url: "/account/settings" },
  ];
  const text = serializeFlow({ startUrl: "/start", setupSteps, mapSteps });
  const parsed = parseFlowText(text, "recorded.flow");

  assert.equal(parsed.startUrl, "/start");
  assert.deepEqual(parsed.steps, [
    ...setupSteps,
    { type: "beginMap" },
    ...mapSteps,
    { type: "endMap" },
  ]);
  assert.deepEqual(parsed.scope.includePrefixes, ["/account", "/home"]);
});

test("deriveScope takes the first path segment of each visited URL", () => {
  assert.deepEqual(
    deriveScope([{ url: "/b/x" }, { url: "/a" }, { url: "/b/y" }, { url: "https://x.org/c" }, {}]),
    ["/a", "/b"],
  );
});

test("Wait, WaitForUrl, WaitForSelector, Submit and Use steps survive a serialize/parse round trip", () => {
  const steps = [
    { type: "wait", ms: 500 },
    { type: "waitForUrl", url: "/dashboard" },
    { type: "waitForSelector", selector: "#results .row" },
    { type: "submit", selector: "form#login" },
    { type: "use", fragment: "sign-in" },
  ];
  const text = serializeFlow({ startUrl: "/", setupSteps: [], mapSteps: steps });
  assert.doesNotMatch(text, /Unknown step type/);
  const parsed = parseFlowText(text, "x.flow");
  assert.deepEqual(parsed.steps.filter((s) => s.type !== "beginMap" && s.type !== "endMap"), steps);
});
