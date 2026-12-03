// Golden-file helper. Compares a value against test/golden/<name>.json.
// Run with UPDATE_GOLDEN=1 to (re)write the golden file after an intended change.
const fs = require("fs");
const path = require("path");
const assert = require("node:assert/strict");

const GOLDEN_DIR = path.join(__dirname, "..", "golden");

function matchGolden(name, actual) {
  const file = path.join(GOLDEN_DIR, `${name}.json`);
  const serialized = JSON.stringify(actual, null, 2) + "\n";
  if (process.env.UPDATE_GOLDEN || !fs.existsSync(file)) {
    fs.mkdirSync(GOLDEN_DIR, { recursive: true });
    fs.writeFileSync(file, serialized);
    return;
  }
  const expected = JSON.parse(fs.readFileSync(file, "utf-8"));
  assert.deepEqual(
    actual,
    expected,
    `Output differs from test/golden/${name}.json. If the change is intended, re-run with UPDATE_GOLDEN=1 and review the diff.`,
  );
}

module.exports = { matchGolden };
